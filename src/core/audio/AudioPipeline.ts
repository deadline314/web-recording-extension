/**
 * Web Audio 音訊管線（offscreen context）。
 *
 *   tab source ──► tabGain ──► tabAnalyser ──► mixDest（進錄製檔，可關）
 *        └────────► playback ──► ctx.destination（使用者持續聽得到分頁聲音）
 *   mic source ──► micGain ──► micAnalyser ──► mixDest（不回放，避免聽到自己）
 *
 * - GainNode 即時調音量（0~2）
 * - AnalyserNode 供音量動畫取樣（時域 RMS，幾乎零成本）
 * - getDetectionSample() 供靜音自動停止：同一組 analyser，不另開音訊資源
 * - dispose() 冪等，集中釋放
 */
import { createLogger } from '@/shared/logger';

const log = createLogger('audio');

type SourceKey = 'tab' | 'mic';

interface Channel {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  analyser: AnalyserNode;
  /** 取樣 buffer 重複使用，不在 rAF/interval 中重新配置 */
  buf: Uint8Array<ArrayBuffer>;
  /** 來源音軌。track 死掉後 analyser 只會讀到 0，靜音偵測必須看得出差別 */
  track: MediaStreamTrack;
  /**
   * 目前設定的音量目標值。
   * setGain 用 setTargetAtTime 平滑過渡，gain.gain.value 會落後於使用者的操作，
   * 因此「這條 channel 還算不算數」要看這個值，不能讀 AudioParam。
   */
  targetGain: number;
}

/** 靜音偵測的取樣結果 */
export interface DetectionSample {
  /** 目前訊號源的 RMS 電平（0~1）；無訊號源時為 0 */
  level: number;
  /** 是否有可用訊號源；false = 無從判斷靜音 */
  hasSource: boolean;
}

/** 靜音偵測的來源優先序：分頁優先，分頁不可用才退麥克風 */
const DETECTION_PRIORITY: readonly SourceKey[] = ['tab', 'mic'];

/** 「量不到」的統一回覆——與「量到 0」是不同的事 */
const NO_SOURCE: DetectionSample = { level: 0, hasSource: false };

export class AudioPipeline {
  #ctx: AudioContext;
  #mixDest: MediaStreamAudioDestinationNode;
  #channels = new Map<SourceKey, Channel>();
  #disposed = false;

  constructor() {
    this.#ctx = new AudioContext();
    this.#mixDest = this.#ctx.createMediaStreamDestination();
  }

  /** 錄製用混音輸出 track（可能為空陣列：純無聲影片） */
  get mixedAudioTracks(): MediaStreamTrack[] {
    return this.#mixDest.stream.getAudioTracks();
  }

  /**
   * 接上分頁音訊。
   * @param recordEnabled 是否混入錄製檔（即使不錄也會回放，避免分頁變成靜音）
   */
  /** @returns 此分頁是否有音訊 track（false = 影片可能無聲，UI 應提示） */
  attachTab(stream: MediaStream, recordEnabled: boolean, gainValue: number): boolean {
    const track = stream.getAudioTracks()[0];
    if (!track) {
      log.warn('tab stream has no audio track');
      return false;
    }
    const ch = this.#makeChannel(stream, track, recordEnabled ? gainValue : 0);
    // 回放：讓使用者繼續聽到分頁聲音（tabCapture 會把原聲導走）
    ch.source.connect(this.#ctx.destination);
    this.#channels.set('tab', ch);
    return true;
  }

  /** 接上麥克風（不回放，避免使用者聽到自己） */
  attachMic(stream: MediaStream, gainValue: number): void {
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    const ch = this.#makeChannel(stream, track, gainValue);
    this.#channels.set('mic', ch);
  }

  /** 麥克風中途拔除等情況：從混音移除，錄製不中斷 */
  detachMic(): void {
    const ch = this.#channels.get('mic');
    if (!ch) return;
    try {
      ch.source.disconnect();
      ch.gain.disconnect();
      ch.analyser.disconnect();
    } catch {
      /* 冪等 */
    }
    this.#channels.delete('mic');
    log.info('mic detached from mix');
  }

  setGain(source: SourceKey, value: number): void {
    const ch = this.#channels.get(source);
    if (!ch) return;
    const clamped = Math.max(0, Math.min(2, value));
    ch.targetGain = clamped;
    // setTargetAtTime：平滑過渡避免爆音
    ch.gain.gain.setTargetAtTime(clamped, this.#ctx.currentTime, 0.02);
  }

  /**
   * 靜音偵測用取樣：回報「現在該看哪個來源、它多大聲」。
   *
   * 退化鏈（每次呼叫都現場重算，來源不綁死在開錄當下）：
   *   分頁可用 → 麥克風可用 → 無訊號源
   *
   * 「可用」＝ channel 存在、targetGain > 0、track 還是 live。一條規則涵蓋
   * 「分頁沒有 audio track」「關掉分頁音訊」「音量滑桿拉到 0」「麥克風被拔」
   * 「音軌中途死掉」，不需要特例分支。
   *
   * 三種「量不到」的情況一律回 hasSource:false 而非 level:0——量不到不是沒聲音，
   * 混為一談會在管線異常時誤停使用者的錄影。
   *
   * 電平讀的是 gain 之後的值，也就是實際會寫進檔案的音量——使用者把音量調到
   * 極小，錄出來本來就近乎無聲，判為靜音是正確的。
   */
  getDetectionSample(): DetectionSample {
    // AudioContext 沒在跑（suspended／closed／已 dispose）時，analyser 讀到的一律
    // 是零。那是「量不到」不是「沒聲音」——不擋這一關就會在管線異常時誤停錄影。
    if (this.#disposed || this.#ctx.state !== 'running') return NO_SOURCE;
    for (const key of DETECTION_PRIORITY) {
      const ch = this.#channels.get(key);
      // 音量歸零＝使用者不要這個來源；track 不是 live＝來源已死。兩者都往下一個退。
      if (!ch || ch.targetGain <= 0 || ch.track.readyState !== 'live') continue;
      const level = this.#levelOf(key);
      // 讀取失敗：同樣是量不到，不是靜音
      return level === null ? NO_SOURCE : { level, hasSource: true };
    }
    return NO_SOURCE;
  }

  /** 各來源即時音量（0~1，時域 RMS）。給音量動畫用。 */
  getLevels(): { tab: number; mic: number } {
    return {
      tab: this.#levelOf('tab') ?? 0,
      mic: this.#levelOf('mic') ?? 0,
    };
  }

  /**
   * @returns 電平 0~1；**null = 讀不到**（沒有這條 channel，或 analyser 拋錯）。
   *
   * 讀不到和「真的是 0」必須分得開：音量條把 null 當 0 顯示無妨，但靜音偵測若把
   * 讀取失敗當成靜音，就會在偵測本身壞掉時誤停錄影。
   */
  #levelOf(key: SourceKey): number | null {
    const ch = this.#channels.get(key);
    if (!ch) return null;
    try {
      ch.analyser.getByteTimeDomainData(ch.buf);
      let sum = 0;
      for (let i = 0; i < ch.buf.length; i++) {
        const v = ((ch.buf[i] ?? 128) - 128) / 128;
        sum += v * v;
      }
      return Math.min(1, Math.sqrt(sum / ch.buf.length) * 2.5);
    } catch {
      return null;
    }
  }

  #makeChannel(stream: MediaStream, track: MediaStreamTrack, gainValue: number): Channel {
    const source = this.#ctx.createMediaStreamSource(stream);
    const gain = this.#ctx.createGain();
    const clamped = Math.max(0, Math.min(2, gainValue));
    gain.gain.value = clamped;
    const analyser = this.#ctx.createAnalyser();
    analyser.fftSize = 256; // 小 fft：低 CPU，音量條夠用
    source.connect(gain);
    gain.connect(analyser);
    analyser.connect(this.#mixDest);
    return { source, gain, analyser, buf: new Uint8Array(analyser.fftSize), targetGain: clamped, track };
  }

  /** 冪等釋放 */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const ch of this.#channels.values()) {
      try {
        ch.source.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.#channels.clear();
    try {
      await this.#ctx.close();
    } catch {
      /* ignore */
    }
    log.info('audio pipeline disposed');
  }
}
