/**
 * 會議提醒 popup 的交接規則（background → popup）。純函式、沒有任何 import：
 * `npm run selfcheck` 用 Node 原生 type stripping 直接載入本檔測試。
 *
 * 為什麼提醒 popup 裡沒有「開始錄影」按鈕：Chrome 只在使用者親自「啟動」擴充功能
 * （點工具列圖示、快捷鍵、右鍵選單）之後才允許擷取分頁。`chrome.action.openPopup()`
 * 打開的 popup 不算啟動——在裡面按錄影一定回「Extension has not been invoked」。
 * 2026-09-15 以 Chrome 152 實測（含對照組），見 docs/design/meeting-reminder-popup.md。
 *
 * 交接方式：background 在 openPopup 前寫入 {tabId, at} 到 chrome.storage.session，
 * popup 打開時讀取並立刻刪除（只用一次）。刻意不用 action.setPopup 換 popup 網址：
 * 那是持久狀態，service worker 若在「設定」與「還原」之間被回收，這個分頁之後使用者
 * 自己點圖示也會一直打開提醒模式——等於錄不了影。session 旗標有 TTL，最壞情況只是過期。
 */

export const REMINDER_KEY = 'meeting-reminder';

/**
 * 旗標有效期。openPopup 到 popup 讀到旗標通常在 1 秒內；逾時代表那次沒開成功，
 * 使用者之後自己點圖示時不能還顯示提醒模式。
 */
export const REMINDER_TTL_MS = 10_000;

export interface PendingReminder {
  /** 偵測到會議的分頁 */
  tabId: number;
  /** 寫入時間（epoch ms） */
  at: number;
}

/** 讀到的旗標是否適用於「現在這個 popup」：同一個分頁、而且沒有過期（時鐘倒退也視為無效） */
export function reminderApplies(pending: unknown, activeTabId: number | null | undefined, now: number): boolean {
  if (activeTabId == null || typeof pending !== 'object' || pending === null) return false;
  const p = pending as Partial<PendingReminder>;
  if (p.tabId !== activeTabId || typeof p.at !== 'number') return false;
  const age = now - p.at;
  return age >= 0 && age <= REMINDER_TTL_MS;
}
