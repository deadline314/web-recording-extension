/**
 * Web Audio 音訊管線（offscreen context）。
 *
 *   tab source ──► tabGain ──► tabAnalyser ──► mixDest（進錄製檔，可關）
 *        └────────► playback ──► ctx.destination（使用者持續聽得到分頁聲音）
 *   mic source ──► micGain ──► micAnalyser ──► mixDest（不回放，避免聽到自己）
 *
 * - GainNode 即時調音量（0~2）
 * - AnalyserNode 供音量動畫取樣（時域 RMS，幾乎零成本）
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
}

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
    if (stream.getAudioTracks().length === 0) {
      log.warn('tab stream has no audio track');
      return false;
    }
    const ch = this.#makeChannel(stream, recordEnabled ? gainValue : 0);
    // 回放：讓使用者繼續聽到分頁聲音（tabCapture 會把原聲導走）
    ch.source.connect(this.#ctx.destination);
    this.#channels.set('tab', ch);
    return true;
  }

  /** 接上麥克風（不回放，避免使用者聽到自己） */
  attachMic(stream: MediaStream, gainValue: number): void {
    if (stream.getAudioTracks().length === 0) return;
    const ch = this.#makeChannel(stream, gainValue);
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
    // setTargetAtTime：平滑過渡避免爆音
    ch.gain.gain.setTargetAtTime(clamped, this.#ctx.currentTime, 0.02);
  }

  /** 各來源即時音量（0~1，時域 RMS）。給音量動畫用。 */
  getLevels(): { tab: number; mic: number } {
    return {
      tab: this.#levelOf('tab'),
      mic: this.#levelOf('mic'),
    };
  }

  #levelOf(key: SourceKey): number {
    const ch = this.#channels.get(key);
    if (!ch) return 0;
    try {
      ch.analyser.getByteTimeDomainData(ch.buf);
      let sum = 0;
      for (let i = 0; i < ch.buf.length; i++) {
        const v = ((ch.buf[i] ?? 128) - 128) / 128;
        sum += v * v;
      }
      return Math.min(1, Math.sqrt(sum / ch.buf.length) * 2.5);
    } catch {
      return 0;
    }
  }

  #makeChannel(stream: MediaStream, gainValue: number): Channel {
    const source = this.#ctx.createMediaStreamSource(stream);
    const gain = this.#ctx.createGain();
    gain.gain.value = Math.max(0, Math.min(2, gainValue));
    const analyser = this.#ctx.createAnalyser();
    analyser.fftSize = 256; // 小 fft：低 CPU，音量條夠用
    source.connect(gain);
    gain.connect(analyser);
    analyser.connect(this.#mixDest);
    return { source, gain, analyser, buf: new Uint8Array(analyser.fftSize) };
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
