/**
 * 「最近錄製」清單（chrome.storage.local）。
 * background 在存檔完成時寫入，popup 直接讀——不必再走一條 message 通道。
 * 只留最後 MAX_RECENT 筆；讀寫皆 fail-soft（壞資料回空陣列，寫失敗只是這筆沒記到）。
 */
import { createLogger } from './logger';

const log = createLogger('recent');
const KEY = 'recent-recordings';

export const MAX_RECENT = 8;

/** 錄影去處：本機下載 / Google Drive / AI Desktop */
export type RecentDest = 'local' | 'drive' | 'ai';

export interface RecentRecording {
  fileName: string;
  dest: RecentDest;
  /** 目的資料夾名稱（本機＝下載子資料夾） */
  folder: string;
  /** Drive webViewLink；本機錄影為 null */
  link: string | null;
  /** 存檔完成時間（epoch ms） */
  at: number;
}

function isEntry(v: unknown): v is RecentRecording {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as RecentRecording).fileName === 'string' &&
    typeof (v as RecentRecording).at === 'number'
  );
}

export async function listRecent(): Promise<RecentRecording[]> {
  try {
    const res = await chrome.storage.local.get(KEY);
    const raw = res[KEY];
    return Array.isArray(raw) ? raw.filter(isEntry).slice(0, MAX_RECENT) : [];
  } catch (e) {
    log.warn('listRecent failed', e);
    return [];
  }
}

export async function addRecent(entry: RecentRecording): Promise<void> {
  try {
    const list = await listRecent();
    await chrome.storage.local.set({ [KEY]: [entry, ...list].slice(0, MAX_RECENT) });
  } catch (e) {
    log.warn('addRecent failed', e);
  }
}
