/**
 * 設定持久化（chrome.storage.local）。
 * - 用 local 而非 sync：Drive 連結清單（最多 50 組）會超過 sync 的單項 8KB 限制
 * - 首次讀取自動從舊版 sync 遷移
 * - schema 版本化 + 預設值合併：新版本加欄位不會壞舊資料
 * - 讀取永不 throw：壞資料自動回退預設值
 */
import type { RecordingConfig } from '@/core/session/types';
import { createLogger } from './logger';

const log = createLogger('settings');

/** 會議頁面錄影提醒設定 */
export interface MeetingPromptSettings {
  enabled: boolean;
  /** URL 包含任一字串即觸發提醒 */
  patterns: string[];
}

/** 已儲存的 Drive 資料夾連結 */
export interface DriveLink {
  name: string;
  url: string;
  addedAt: number;
}

export const MAX_DRIVE_LINKS = 50;

/** 會議歸檔設定（可選功能，預設關閉） */
export interface ArchiveSettings {
  enabled: boolean;
  /** Downloads 之下的歸檔子資料夾 */
  subfolder: string;
  /** 輸出 .meta.json 中繼資料（供 AI Desktop / 自動化流程使用） */
  writeSidecar: boolean;
  /** 存檔後自動開啟所選 Drive 資料夾（方便拖放上傳） */
  openDriveAfterSave: boolean;
  /** Drive 連線功能總開關（預設關閉；開啟並設定 client ID 後相關功能才出現） */
  driveAuthEnabled: boolean;
  /** 錄完自動以 OAuth 直傳 Google Drive */
  uploadToDrive: boolean;
  driveLinks: DriveLink[];
  /** 目前選用的 Drive 連結（url） */
  activeDriveLink: string | null;
}

/** 介面主題 */
export type ThemeId = 'dark' | 'capy' | 'light' | 'ocean' | 'forest' | 'sakura';

/** 字體大小（std = 預設，同時也是最小） */
export type FontScale = 'std' | 'lg' | 'xl';

export interface UiSettings {
  theme: ThemeId;
  fontScale: FontScale;
  /** 'auto' = 跟隨瀏覽器語言 */
  language: string;
}

export interface AppSettings {
  schemaVersion: 1;
  recording: RecordingConfig;
  meetingPrompt: MeetingPromptSettings;
  archive: ArchiveSettings;
  ui: UiSettings;
}

export const DEFAULT_SETTINGS: AppSettings = {
  schemaVersion: 1,
  recording: {
    width: 1920,
    height: 1080,
    frameRate: 30,
    format: 'auto',
    mimeType: '',
    videoBitsPerSecond: 8_000_000,
    audioBitsPerSecond: 192_000,
    timesliceMs: 2000,
    tabAudio: { enabled: true, gain: 1 },
    mic: {
      enabled: false,
      gain: 1,
      deviceId: null,
      processing: 'meeting',
    },
    destination: 'local',
    askWhereToSave: false,
    countdownSec: 3,
  },
  meetingPrompt: {
    enabled: true,
    patterns: [
      'meet.google.com',
      'zoom.us/j/',
      'zoom.us/wc/',
      'teams.microsoft.com',
      'teams.live.com',
      'webex.com/meet',
      'whereby.com',
    ],
  },
  archive: {
    enabled: false,
    subfolder: 'Capyture',
    writeSidecar: false, // 預設不產生 .meta.json，需要 AI 分析的人再開
    openDriveAfterSave: false,
    driveAuthEnabled: false,
    uploadToDrive: false,
    driveLinks: [],
    activeDriveLink: null,
  },
  ui: {
    theme: 'dark',
    fontScale: 'std',
    language: 'auto',
  },
};

const KEY = 'app-settings';

/** 深度合併：以預設值為底，僅覆蓋已知欄位（容錯：未知/缺漏欄位自動補齊） */
function mergeWithDefaults(stored: unknown): AppSettings {
  if (typeof stored !== 'object' || stored === null) return structuredClone(DEFAULT_SETTINGS);
  const merge = <T extends object>(base: T, over: Partial<T>): T => {
    const out = { ...base };
    for (const k of Object.keys(base) as (keyof T)[]) {
      const o = over?.[k];
      if (o === undefined) continue;
      const b = base[k];
      if (typeof b === 'object' && b !== null && !Array.isArray(b)) {
        out[k] = merge(b as object, o as object) as T[keyof T];
      } else if (typeof o === typeof b || b === null || o === null) {
        out[k] = o as T[keyof T];
      }
    }
    return out;
  };
  return merge(structuredClone(DEFAULT_SETTINGS), stored as Partial<AppSettings>);
}

export async function loadSettings(): Promise<AppSettings> {
  try {
    let res = await chrome.storage.local.get(KEY);
    if (res[KEY] === undefined) {
      // 舊版存在 sync：搬移一次
      try {
        const old = await chrome.storage.sync.get(KEY);
        if (old[KEY] !== undefined) {
          res = old;
          void chrome.storage.local.set({ [KEY]: old[KEY] }).catch(() => {});
        }
      } catch {
        /* sync 不可用即略過 */
      }
    }
    return mergeWithDefaults(res[KEY]);
  } catch (e) {
    log.warn('loadSettings failed, using defaults', e);
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  try {
    // 容錯：超量連結直接截斷，避免寫入失敗
    settings.archive.driveLinks = settings.archive.driveLinks.slice(0, MAX_DRIVE_LINKS);
    await chrome.storage.local.set({ [KEY]: settings });
  } catch (e) {
    log.warn('saveSettings failed', e);
  }
}
