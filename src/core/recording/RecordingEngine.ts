/**
 * MediaRecorder 包裝。
 * - timeslice 切片：chunk 交給 onChunk 後不保留任何引用（記憶體平坦的關鍵）
 * - stop() 帶 watchdog：onstop 不觸發也會在 timeout 後 resolve（拿得到多少存多少）
 * - onerror 統一走 onFatal 回呼
 */
import { AppError, serializeError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';

const log = createLogger('engine');

const STOP_WATCHDOG_MS = 8_000;

export interface EngineOptions {
  mimeType: string;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
  timesliceMs: number;
}

export interface EngineCallbacks {
  /** 每個 timeslice 觸發一次；實作端必須立刻消化 blob、不可堆積 */
  onChunk: (blob: Blob) => void;
  onFatal: (error: AppError) => void;
}

export class RecordingEngine {
  #recorder: MediaRecorder;
  #stopped = false;
  #stopResolvers: (() => void)[] = [];
  readonly mimeType: string;

  constructor(stream: MediaStream, opts: EngineOptions, callbacks: EngineCallbacks) {
    this.mimeType = opts.mimeType;
    this.#recorder = new MediaRecorder(stream, {
      mimeType: opts.mimeType,
      ...(opts.videoBitsPerSecond > 0 ? { videoBitsPerSecond: opts.videoBitsPerSecond } : {}),
      ...(opts.audioBitsPerSecond > 0 ? { audioBitsPerSecond: opts.audioBitsPerSecond } : {}),
    });

    this.#recorder.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) callbacks.onChunk(ev.data);
    };

    this.#recorder.onerror = (ev) => {
      const err = (ev as unknown as { error?: DOMException }).error;
      // 帶上當下的容器／編碼格式：這個錯誤跟「裝置 × 格式」的組合高度相關，
      // 而且很難重現——下次回報時沒有這行就無從查起。
      log.error(`MediaRecorder error (mimeType=${opts.mimeType})`, err);
      callbacks.onFatal(
        new AppError('RECORDER_ERROR', `${err?.message ?? 'unknown recorder error'} (${opts.mimeType})`),
      );
    };

    this.#recorder.onstop = () => {
      this.#stopped = true;
      for (const resolve of this.#stopResolvers) resolve();
      this.#stopResolvers = [];
    };

    this.start = this.start.bind(this);
    this.#timesliceMs = opts.timesliceMs;
  }

  #timesliceMs: number;

  get state(): RecordingState {
    return this.#recorder.state;
  }

  start(): void {
    this.#recorder.start(this.#timesliceMs);
    log.info(`recording started (${this.mimeType}, slice=${this.#timesliceMs}ms)`);
  }

  pause(): void {
    if (this.#recorder.state === 'recording') this.#recorder.pause();
  }

  resume(): void {
    if (this.#recorder.state === 'paused') this.#recorder.resume();
  }

  /**
   * 停止並等待最後一批資料 flush。
   * watchdog：onstop 若 STOP_WATCHDOG_MS 內未觸發，照樣 resolve（資料能救多少是多少）。
   */
  async stop(): Promise<void> {
    if (this.#stopped || this.#recorder.state === 'inactive') return;
    const stopped = new Promise<void>((resolve) => this.#stopResolvers.push(resolve));
    try {
      this.#recorder.requestData();
    } catch (e) {
      log.warn('requestData failed', serializeError(e));
    }
    try {
      this.#recorder.stop();
    } catch (e) {
      log.warn('recorder.stop threw', serializeError(e));
      return; // 已經 inactive
    }
    await Promise.race([
      stopped,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          log.warn('stop watchdog fired — forcing finalize');
          resolve();
        }, STOP_WATCHDOG_MS),
      ),
    ]);
  }
}
