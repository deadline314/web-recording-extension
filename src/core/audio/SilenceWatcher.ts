/**
 * 靜音累積判定（純邏輯）。
 *
 * 刻意不 import 任何東西、不碰 DOM／chrome API、不自己讀時鐘——時間由呼叫端注入。
 * 因此它可以用 `node` 直接跑（見 scripts/silence-watcher.selfcheck.mjs），
 * 也讓「暫停時不累積」變成免費的：呼叫端傳進來的是錄製經過時間，暫停時它本來
 * 就會凍結，delta 自然為 0。
 *
 * 設計成吃 options 而非讀模組常數：日後要開放成使用者設定，只需換掉建構參數。
 */

export interface SilenceWatcherOptions {
  /** 連續靜音多久即視為逾時（ms） */
  timeoutMs: number;
  /** 錄製開始後的寬限期（ms）：這段時間內照樣取樣，但一律不累積 */
  graceMs: number;
  /** RMS 電平門檻（0~1）：低於此值視為靜音 */
  threshold: number;
  /**
   * 單次取樣可累積的時間上限（ms）。
   * 系統休眠或 timer 被延遲時，兩次取樣的間隔可能暴增；夾住 delta 可確保累積量
   * 貼近「實際觀測到的靜音樣本數」，而不是被一次時間跳躍灌爆。
   */
  maxStepMs: number;
}

export class SilenceWatcher {
  readonly #opts: SilenceWatcherOptions;
  #lastMs = 0;
  #silentMs = 0;
  /** 觸發後上鎖，只回報一次 */
  #fired = false;

  constructor(opts: SilenceWatcherOptions) {
    this.#opts = opts;
  }

  /** 目前累積的連續靜音時間（ms）。給 log／未來的 UI 倒數用。 */
  get silentMs(): number {
    return this.#silentMs;
  }

  /** 是否已經回報過逾時 */
  get fired(): boolean {
    return this.#fired;
  }

  /** 累積歸零（resume、或呼叫端判定「使用者剛動過手」時用）。不解除 latch。 */
  reset(): void {
    this.#silentMs = 0;
  }

  /**
   * 餵一次取樣。
   *
   * @param elapsedMs  錄製經過時間（已扣除暫停）；暫停期間應保持不變
   * @param level      目前訊號源的 RMS 電平（0~1）
   * @param hasSource  是否有可用訊號源；false = 無從判斷，累積歸零
   * @returns true = 剛達到逾時，呼叫端應停止錄影（只會回 true 一次）
   */
  update(elapsedMs: number, level: number, hasSource: boolean): boolean {
    // 起點取 max(上次取樣, 寬限期結束)：跨越寬限期邊界的那一次取樣，只計入
    // 寬限期之後的部分。時鐘倒退（不該發生）夾成 0，不產生負累積。
    const from = Math.max(this.#lastMs, this.#opts.graceMs);
    const delta = Math.min(Math.max(0, elapsedMs - from), this.#opts.maxStepMs);
    this.#lastMs = elapsedMs;

    if (this.#fired) return false;

    // 寬限期／無訊號源／有聲音：三種情況都歸零重算
    if (elapsedMs < this.#opts.graceMs || !hasSource || !(level < this.#opts.threshold)) {
      // 注意 !(level < threshold)：NaN 電平視為「有聲音」，寧可不停也不要誤停
      this.#silentMs = 0;
      return false;
    }

    this.#silentMs += delta;
    if (this.#silentMs < this.#opts.timeoutMs) return false;
    this.#fired = true;
    return true;
  }
}
