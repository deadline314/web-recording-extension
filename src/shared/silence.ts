/**
 * 靜音自動停止的政策常數（單一事實來源）。
 *
 * 刻意獨立成模組而不是塞在 RecordingSession 裡：popup 的說明文案要用同一組數字，
 * 但 popup 不該為了讀一個常數而 import 整個錄製堆疊。這裡零 import、零副作用，
 * background / offscreen / popup 都可以安全引用。
 *
 * 日後要開放成使用者設定，就把這裡換成從 settings 讀 —— SilenceWatcher 吃的是
 * 建構參數，本身不用改。
 */
import type { SilenceWatcherOptions } from '@/core/audio/SilenceWatcher';

const MIN = 60_000;

export const SILENCE: SilenceWatcherOptions & {
  /** 取樣間隔（ms）：0.5 秒。夠密到不會漏掉短暫的說話空隙，成本仍趨近於零 */
  sampleIntervalMs: number;
} = {
  /** 連續靜音滿 5 分鐘 → 自動結束並存檔 */
  timeoutMs: 5 * MIN,
  /** 開錄後 5 分鐘寬限：「先按錄影、再進會議室」不該被切掉 */
  graceMs: 5 * MIN,
  /** RMS 門檻。訂在底噪之上——視訊會議分頁的「無聲」不是數位零 */
  threshold: 0.02,
  /** 休眠／timer 延遲造成的時間跳躍，單次最多只計 2 秒 */
  maxStepMs: 2_000,
  sampleIntervalMs: 500,
};

/** 給 UI 文案用的分鐘數（避免各語系把數字寫死，改常數就會說謊） */
export const SILENCE_TIMEOUT_MIN = Math.round(SILENCE.timeoutMs / MIN);
export const SILENCE_GRACE_MIN = Math.round(SILENCE.graceMs / MIN);
