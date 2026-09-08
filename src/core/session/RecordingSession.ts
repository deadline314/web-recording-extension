/**
 * Offscreen 端錄製會話編排器：capture → audio → engine → sink 的組裝與生命週期。
 *
 * 容錯重點：
 * - 啟動失敗：已建立的資源全部回收（不留半開狀態）
 * - 分頁關閉 / 擷取終止（track onended）→ 自動 finalize 存檔
 * - 麥克風中途拔除 → 移除混音、繼續錄、回報降級
 * - sink fatal（寫入失敗/背壓/配額）→ salvage：先保資料再報錯
 * - 配額巡檢：錄製中每 30s 檢查，逼近上限自動停止
 * - 靜音巡檢：分頁（或退化後的麥克風）持續無聲達上限自動停止存檔
 * - dispose 冪等、每步獨立 try/catch
 */
import { AppError, serializeError, type SerializedError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import { AudioPipeline } from '@/core/audio/AudioPipeline';
import { SilenceWatcher } from '@/core/audio/SilenceWatcher';
import { SILENCE } from '@/shared/silence';
import type { CaptureAdapter } from '@/core/capture/CaptureAdapter';
import {
  isAudioMimeType,
  needsMp4DurationPatch,
  pickAudioMimeType,
  pickMimeType,
} from '@/core/recording/codec';
import { isAudioOnly, needsTabStream } from './captureMode';
import { patchMp4Duration } from '@/core/recording/mp4DurationPatch';
import { RecordingEngine } from '@/core/recording/RecordingEngine';
import { OpfsSink } from '@/core/storage/OpfsSink';
import {
  assertEnoughQuota,
  deleteRecordingFile,
  getRecordingFile,
  getRecordingFileHandle,
  isQuotaHealthy,
} from '@/core/storage/opfsUtil';
import type { RecordingConfig, RecordingResult, RecordingStats } from './types';

const log = createLogger('session');

const QUOTA_CHECK_INTERVAL_MS = 30_000;
const STATS_INTERVAL_MS = 1_000;

export interface SessionEvents {
  /** 每秒回報統計 */
  onStats: (stats: RecordingStats) => void;
  /** 完成（含自動停止）：blobUrl 供 background 下載 */
  onFinalized: (blobUrl: string, result: RecordingResult) => void;
  /** fatal：已盡力救援（salvaged = 是否有救回資料成為孤兒檔） */
  onFatal: (error: SerializedError, salvaged: boolean) => void;
}

type Phase = 'idle' | 'starting' | 'active' | 'finalizing' | 'done';

export class RecordingSession {
  #phase: Phase = 'idle';
  #capture: CaptureAdapter;
  #pipeline: AudioPipeline | null = null;
  #engine: RecordingEngine | null = null;
  #sink: OpfsSink | null = null;
  #events: SessionEvents;
  #degraded: string[] = [];
  #fileName = '';
  #startedAt = 0;
  #pausedAccum = 0;
  #pausedAt = 0;
  #statsTimer: ReturnType<typeof setInterval> | null = null;
  #quotaTimer: ReturnType<typeof setInterval> | null = null;
  #silenceTimer: ReturnType<typeof setInterval> | null = null;
  #silence: SilenceWatcher | null = null;
  #blobUrl: string | null = null;
  #micStream: MediaStream | null = null;

  constructor(capture: CaptureAdapter, events: SessionEvents) {
    this.#capture = capture;
    this.#events = events;
  }

  get active(): boolean {
    return this.#phase === 'starting' || this.#phase === 'active' || this.#phase === 'finalizing';
  }

  get activeFileName(): string | null {
    return this.active ? this.#fileName : null;
  }

  setGain(source: 'tab' | 'mic', value: number): void {
    this.#pipeline?.setGain(source, value);
  }

  getLevels(): { tab: number; mic: number } {
    return this.#pipeline?.getLevels() ?? { tab: 0, mic: 0 };
  }

  /**
   * @param streamId 分頁擷取的 streamId。**純麥克風模式為 null**——那個模式不需要
   *                 `tabCapture`，連帶不需要分頁擷取權限。
   */
  async start(
    streamId: string | null,
    config: RecordingConfig,
    fileName: string,
  ): Promise<{ degraded: string[] }> {
    if (this.#phase !== 'idle') throw new AppError('INVALID_STATE', `session phase=${this.#phase}`);
    this.#phase = 'starting';
    this.#fileName = fileName;
    this.#degraded = [];

    try {
      await assertEnoughQuota();
      const audioOnly = isAudioOnly(config);
      // 開始前就確定 codec，不會錄到一半才失敗；偏好不支援時 fallback 並回報 degraded。
      // 純音訊與錄影是兩條獨立的候選鏈——popup 帶進來的 mimeType 必須屬於正確的那條，
      // 否則（例如使用者剛取消勾選分頁影像）會拿影片容器去錄純音訊。
      let mimeType: string;
      const preferOk =
        !!config.mimeType &&
        isAudioMimeType(config.mimeType) === audioOnly &&
        MediaRecorder.isTypeSupported(config.mimeType);
      if (preferOk) {
        mimeType = config.mimeType;
      } else if (audioOnly) {
        const picked = pickAudioMimeType();
        mimeType = picked.mimeType;
        if (picked.fellBack) this.#degraded.push('FORMAT_FALLBACK');
      } else {
        const picked = pickMimeType(config.format);
        mimeType = picked.mimeType;
        if (config.mimeType !== '' || picked.fellBack) this.#degraded.push('FORMAT_FALLBACK');
      }

      // 1) 分頁串流（純麥克風模式完全跳過）
      let tabStream: MediaStream | null = null;
      let videoTrack: MediaStreamTrack | null = null;
      if (needsTabStream(config)) {
        if (!streamId) throw new AppError('CAPTURE_FAILED', 'tab stream required but no streamId');
        tabStream = await this.#capture.acquireTabStream(streamId, config);
        if (config.video.enabled) {
          videoTrack = tabStream.getVideoTracks()[0] ?? null;
          if (!videoTrack) throw new AppError('CAPTURE_FAILED', 'no video track');
        }
      }

      // 2) 音訊管線
      this.#pipeline = new AudioPipeline();
      let tabAudioRecording = false;
      if (tabStream) {
        const tabHasAudio = this.#pipeline.attachTab(tabStream, config.tabAudio.enabled, config.tabAudio.gain);
        tabAudioRecording = config.tabAudio.enabled && tabHasAudio;
        if (config.tabAudio.enabled && !tabHasAudio) {
          // 分頁本身沒有聲音來源（對應常見差評「錄不到系統聲音」）→ 即時告知使用者
          this.#degraded.push('TAB_AUDIO_MISSING');
        }
      }

      let micRecording = false;
      if (config.mic.enabled) {
        try {
          this.#micStream = await this.#capture.acquireMicStream(config.mic);
          this.#pipeline.attachMic(this.#micStream, config.mic.gain);
          this.#watchMic(this.#micStream);
          micRecording = true;
        } catch (e) {
          // 降級：麥克風失敗不中斷錄影
          log.warn('mic acquisition failed — degrading to tab audio only', e);
          this.#degraded.push('MIC_FAILED');
        }
      }

      // 純音訊模式下所有音訊來源都掛掉 = 錄出來必定是空檔案。
      // 錄影模式還有畫面可留（無聲影片仍是個檔案），純音訊沒有，寧可當場失敗。
      if (audioOnly && !tabAudioRecording && !micRecording) {
        throw new AppError('CAPTURE_FAILED', 'audio-only recording has no usable audio source');
      }

      // 3) sink（fatal 走 salvage）
      this.#sink = new OpfsSink((err) => void this.#salvage(err));
      await this.#sink.open(fileName);

      // 4) 錄製串流 = （影像）+ 混音
      const recStream = new MediaStream([
        ...(videoTrack ? [videoTrack] : []),
        ...this.#pipeline.mixedAudioTracks,
      ]);
      this.#engine = new RecordingEngine(
        recStream,
        {
          mimeType,
          // 沒有影像就不能傳影像位元率：MediaRecorder 會據此配置編碼器
          videoBitsPerSecond: videoTrack ? config.videoBitsPerSecond : 0,
          audioBitsPerSecond: config.audioBitsPerSecond,
          timesliceMs: config.timesliceMs,
        },
        {
          onChunk: (blob) => this.#sink?.write(blob),
          onFatal: (err) => void this.#salvage(err),
        },
      );

      // 5) 分頁被關 / 擷取被終止 → 自動存檔。
      // 錄影模式看 video track；純音訊模式沒有 video track，改看分頁的 audio track。
      // 純麥克風模式沒有任何分頁串流，改由 background 的 tabs.onRemoved 負責。
      const tabLifecycleTrack = videoTrack ?? tabStream?.getAudioTracks()[0] ?? null;
      tabLifecycleTrack?.addEventListener('ended', () => {
        log.info('tab track ended — auto stop');
        void this.stop('TAB_CLOSED');
      });

      this.#engine.start();
      this.#startedAt = Date.now();
      this.#silence = new SilenceWatcher(SILENCE);
      this.#startTimers();
      this.#phase = 'active';
      log.info('session active:', fileName);
      return { degraded: this.#degraded };
    } catch (e) {
      await this.#disposeResources(); // 啟動失敗：不留半開狀態
      this.#phase = 'idle';
      throw e;
    }
  }

  pause(): void {
    if (this.#phase !== 'active') return;
    this.#engine?.pause();
    this.#pausedAt = Date.now();
  }

  resume(): void {
    if (this.#phase !== 'active') return;
    this.#engine?.resume();
    if (this.#pausedAt > 0) {
      this.#pausedAccum += Date.now() - this.#pausedAt;
      this.#pausedAt = 0;
    }
    // 使用者剛動過手 = 人在，靜音累積重新算起
    // （暫停期間本來就不會累積：#elapsedMs() 在暫停時凍結）
    this.#silence?.reset();
  }

  /** 正常停止（或自動停止）：finalize → blob URL → onFinalized */
  async stop(autoStopReason: string | null): Promise<void> {
    if (this.#phase !== 'active') return; // 冪等：重複 stop 直接忽略
    this.#phase = 'finalizing';
    this.#stopTimers();

    const durationMs = this.#elapsedMs();
    const mimeType = this.#engine?.mimeType ?? '';
    try {
      await this.#engine?.stop(); // 含 watchdog
      const artifact = await this.#sink!.finalize();
      // fMP4 時長修補：讓 Windows 內建播放器等依賴 moov duration 的播放器能拖時間軸
      //（就地位元組修補，失敗靜默略過、不影響存檔）。
      // 音訊的 audio/mp4 同樣是 fragmented MP4，同一支 patch 通用。
      if (needsMp4DurationPatch(mimeType)) {
        await patchMp4Duration(await getRecordingFileHandle(artifact.fileName), durationMs);
      }
      const file = await getRecordingFile(artifact.fileName);
      this.#blobUrl = URL.createObjectURL(file);
      await this.#disposeResources();
      this.#phase = 'done';
      this.#events.onFinalized(this.#blobUrl, {
        fileName: artifact.fileName,
        sizeBytes: artifact.sizeBytes,
        durationMs,
        autoStopReason,
      });
    } catch (e) {
      log.error('stop failed', e);
      await this.#disposeResources();
      this.#phase = 'done';
      // 資料已在 OPFS（sink finalize 盡力 close），標記為可救援
      this.#events.onFatal(serializeError(e), true);
    }
  }

  /** fatal 救援路徑：先保資料，再報錯 */
  async #salvage(error: AppError): Promise<void> {
    if (this.#phase !== 'active') return;
    this.#phase = 'finalizing';
    this.#stopTimers();
    log.error('salvaging after fatal:', error.code);
    let salvaged = false;
    try {
      await this.#engine?.stop();
    } catch {
      /* 盡力而為 */
    }
    try {
      const artifact = await this.#sink?.finalize();
      salvaged = (artifact?.sizeBytes ?? 0) > 0;
    } catch {
      /* 盡力而為 */
    }
    await this.#disposeResources();
    this.#phase = 'done';
    this.#events.onFatal(serializeError(error), salvaged);
  }

  /** 匯出成功後的清理：revoke URL + 刪 OPFS 暫存 */
  async cleanup(blobUrl: string, fileName: string): Promise<void> {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      /* ignore */
    }
    await deleteRecordingFile(fileName);
    this.#phase = 'idle';
  }

  /** 麥克風拔除監測 */
  #watchMic(stream: MediaStream): void {
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    track.addEventListener('ended', () => {
      log.warn('mic track ended — detaching from mix');
      this.#pipeline?.detachMic();
      this.#degraded.push('MIC_FAILED');
    });
  }

  #elapsedMs(): number {
    if (this.#startedAt === 0) return 0;
    const pausedNow = this.#pausedAt > 0 ? Date.now() - this.#pausedAt : 0;
    return Date.now() - this.#startedAt - this.#pausedAccum - pausedNow;
  }

  #startTimers(): void {
    this.#statsTimer = setInterval(() => {
      this.#events.onStats({
        bytesWritten: this.#sink?.bytesWritten ?? 0,
        durationMs: this.#elapsedMs(),
        degraded: this.#degraded,
      });
    }, STATS_INTERVAL_MS);

    this.#quotaTimer = setInterval(() => {
      void isQuotaHealthy().then((ok) => {
        if (!ok) {
          log.warn('quota low — auto stopping to preserve recording');
          void this.stop('OPFS_QUOTA');
        }
      });
    }, QUOTA_CHECK_INTERVAL_MS);

    // 靜音巡檢：整段包 try/catch——偵測壞掉只是少一個便利功能，絕不能弄掉錄影
    this.#silenceTimer = setInterval(() => {
      try {
        const watcher = this.#silence;
        const pipeline = this.#pipeline;
        if (!watcher || !pipeline) return;
        const { level, hasSource } = pipeline.getDetectionSample();
        if (!watcher.update(this.#elapsedMs(), level, hasSource)) return;
        log.info('silence timeout — auto stopping and saving');
        void this.stop('SILENCE_TIMEOUT');
      } catch (e) {
        log.warn('silence check failed (recording unaffected)', e);
      }
    }, SILENCE.sampleIntervalMs);
  }

  #stopTimers(): void {
    if (this.#statsTimer) clearInterval(this.#statsTimer);
    if (this.#quotaTimer) clearInterval(this.#quotaTimer);
    if (this.#silenceTimer) clearInterval(this.#silenceTimer);
    this.#statsTimer = null;
    this.#quotaTimer = null;
    this.#silenceTimer = null;
  }

  /** 冪等資源釋放；每步獨立 try/catch */
  async #disposeResources(): Promise<void> {
    this.#stopTimers();
    try {
      this.#capture.releaseAll();
    } catch {
      /* ignore */
    }
    try {
      await this.#pipeline?.dispose();
    } catch {
      /* ignore */
    }
    this.#pipeline = null;
    this.#engine = null;
    this.#silence = null;
    this.#micStream = null;
  }
}
