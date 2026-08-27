/**
 * Offscreen document：錄製執行環境（薄殼，只做組裝與訊息接線）。
 * 重活（擷取/音訊/編碼/寫檔）都在這裡，popup 關掉錄製不中斷。
 */
import { ChromeTabCaptureAdapter } from '@/core/capture/ChromeTabCapture';
import { RecordingSession } from '@/core/session/RecordingSession';
import { getRecordingFile } from '@/core/storage/opfsUtil';
import { handleMessages, send } from '@/messaging/bus';
import { LEVELS_PORT, type LevelsMessage } from '@/messaging/protocol';
import { AppError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';

const log = createLogger('offscreen');

const LEVELS_PUSH_INTERVAL_MS = 50; // ~20Hz，popup 關閉自動停止

let session: RecordingSession | null = null;

// ---------- 分頁音量預覽（idle 時）：取樣 + 原樣回放，零寫檔零編碼 ----------
let previewCtx: AudioContext | null = null;
let previewStream: MediaStream | null = null;
let previewAnalyser: AnalyserNode | null = null;
let previewBuf: Uint8Array<ArrayBuffer> | null = null;

async function startTabPreview(streamId: string): Promise<void> {
  stopTabPreview();
  if (session?.active) return; // 錄製中由 session 提供 levels
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId },
    },
  } as unknown as MediaStreamConstraints);
  previewStream = stream;
  previewCtx = new AudioContext();
  const source = previewCtx.createMediaStreamSource(stream);
  previewAnalyser = previewCtx.createAnalyser();
  previewAnalyser.fftSize = 256;
  previewBuf = new Uint8Array(previewAnalyser.fftSize);
  source.connect(previewAnalyser);
  source.connect(previewCtx.destination); // 回放：使用者持續聽到分頁聲音
  log.info('tab preview started');
}

function stopTabPreview(): void {
  if (previewStream) {
    for (const track of previewStream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* 冪等 */
      }
    }
  }
  previewStream = null;
  if (previewCtx) {
    void previewCtx.close().catch(() => {});
  }
  previewCtx = null;
  previewAnalyser = null;
  previewBuf = null;
}

function tabPreviewLevel(): number {
  if (!previewAnalyser || !previewBuf) return 0;
  try {
    previewAnalyser.getByteTimeDomainData(previewBuf);
    let sum = 0;
    for (let i = 0; i < previewBuf.length; i++) {
      const v = ((previewBuf[i] ?? 128) - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / previewBuf.length) * 2.5);
  } catch {
    return 0;
  }
}

function createSession(): RecordingSession {
  return new RecordingSession(new ChromeTabCaptureAdapter(), {
    onStats: (stats) => {
      void send('background', 'rec/stats', stats).catch(() => {
        /* SW 暫時休眠等情況：下一秒再試 */
      });
    },
    onFinalized: (blobUrl, result) => {
      void send('background', 'rec/finalized', { blobUrl, result }).catch((e) =>
        log.error('failed to report finalized', e),
      );
    },
    onFatal: (error, salvaged) => {
      void send('background', 'rec/fatal', { error, salvaged }).catch((e) =>
        log.error('failed to report fatal', e),
      );
    },
  });
}

handleMessages('offscreen', {
  'rec/start': async ({ streamId, config, fileName }) => {
    if (session?.active) {
      // 單一 session 鎖：不允許並發錄製
      throw new AppError('INVALID_STATE', 'a session is already active');
    }
    stopTabPreview(); // 同一分頁不能同時被兩個擷取持有：先釋放預覽
    session = createSession();
    return session.start(streamId, config, fileName);
  },
  'rec/stop': async ({ reason }) => {
    await session?.stop(reason);
  },
  'rec/pause': () => {
    session?.pause();
  },
  'rec/resume': () => {
    session?.resume();
  },
  'rec/ping': () => 'pong' as const,
  'rec/cleanup': async ({ blobUrl, fileName }) => {
    await session?.cleanup(blobUrl, fileName);
    session = null;
  },
  'audio/setGain': ({ source, value }) => {
    session?.setGain(source, value);
  },
  'preview/startTab': ({ streamId }) => startTabPreview(streamId),
  'preview/stop': () => {
    stopTabPreview();
  },
  'orphan/makeUrl': async ({ name }) => {
    const file = await getRecordingFile(name);
    return { blobUrl: URL.createObjectURL(file) };
  },
});

/** 音量推送：popup 連上 Port 才推，斷線即停（不浪費 CPU）。
 *  同時只保留一條 Port——popup 重開（或快速開關）時舊 Port 的 onDisconnect
 *  不保證先到，沒有這道保險就會留下多個 20Hz timer 一直跑。 */
let levelsPort: chrome.runtime.Port | null = null;
let levelsTimer: ReturnType<typeof setInterval> | null = null;

function stopLevelsPush(): void {
  if (levelsTimer) clearInterval(levelsTimer);
  levelsTimer = null;
  levelsPort = null;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== LEVELS_PORT) return;
  if (levelsPort) {
    try {
      levelsPort.disconnect();
    } catch {
      /* 已斷線 */
    }
  }
  stopLevelsPush();
  levelsPort = port;
  levelsTimer = setInterval(() => {
    // 沒有音源時完全不送：popup 停在設定頁／預覽尚未啟動時零訊息成本
    const hasSource = session?.active || previewAnalyser != null;
    if (!hasSource) return;
    const levels: LevelsMessage = session?.active
      ? session.getLevels()
      : { tab: tabPreviewLevel(), mic: 0 };
    try {
      port.postMessage(levels);
    } catch {
      stopLevelsPush();
    }
  }, LEVELS_PUSH_INTERVAL_MS);
  port.onDisconnect.addListener(() => {
    if (levelsPort === port) stopLevelsPush();
    stopTabPreview(); // popup 關閉即釋放預覽擷取
  });
});

log.info('offscreen ready');
