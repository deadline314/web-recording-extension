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

/** AI Desktop 串接（一次設定，之後全自動）：
 *  填後端網址 → 後端回「已連動 KB 的 Drive 資料夾」清單 → 選一個。
 *  之後每次錄影：直傳該資料夾 → 通知後端自動轉錄，全程不再需要任何輸入。 */
export interface AiDesktopSettings {
  /** 勾選才啟用（上傳目的地切換＋轉錄回呼） */
  enabled: boolean;
  /** AI Desktop 後端網址（如 https://xxx.a.run.app） */
  baseUrl: string;
  /** 選定的歸檔資料夾（來自後端 linked-folders；Drive folder id） */
  folderId: string;
  folderName: string;
  kbName: string;
}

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
  /** 目前選用的 Drive 連結（url）——1.5.0 起改用 driveFolderId，欄位保留以免舊資料遺失 */
  activeDriveLink: string | null;
  /** 檔案儲存位置＝Google Drive 時選定的目的資料夾（空字串 = 未選，回退「下載/subfolder」路徑模式） */
  driveFolderId: string;
  driveFolderName: string;
  /** AI Desktop 串接（巢狀物件由 mergeWithDefaults 自動補齊；舊設定相容） */
  aiDesktop: AiDesktopSettings;
}

/** 介面主題：system = 跟隨作業系統的深淺色偏好 */
export type ThemeId = 'system' | 'light' | 'dark';

export interface UiSettings {
  theme: ThemeId;
  /** 'auto' = 跟隨瀏覽器語言 */
  language: string;
}

export interface AppSettings {
  /** 設定 schema 版本（一次性遷移見 loadSettings/migrate） */
  schemaVersion: number;
  recording: RecordingConfig;
  meetingPrompt: MeetingPromptSettings;
  archive: ArchiveSettings;
  ui: UiSettings;
}

/** 畫質檔位。使用者只選這三個，解析度／FPS／影像位元率一併決定。 */
export type QualityId = 'low' | 'medium' | 'high';

/** 三段畫質預設（音訊位元率固定 192 kbps，不開放調整） */
export const QUALITY_PRESETS: Record<
  QualityId,
  Pick<RecordingConfig, 'width' | 'height' | 'frameRate' | 'videoBitsPerSecond'>
> = {
  low: { width: 1280, height: 720, frameRate: 5, videoBitsPerSecond: 1_000_000 },
  medium: { width: 1280, height: 720, frameRate: 15, videoBitsPerSecond: 2_000_000 },
  high: { width: 1920, height: 1080, frameRate: 30, videoBitsPerSecond: 6_000_000 },
};

export const QUALITY_IDS = ['low', 'medium', 'high'] as const;

/** 目前設定對應的檔位；遷移後必定命中，未命中（手動改過儲存值）回退 low */
export function qualityOf(rec: RecordingConfig): QualityId {
  return (
    QUALITY_IDS.find((id) => {
      const p = QUALITY_PRESETS[id];
      return (
        p.width === rec.width &&
        p.height === rec.height &&
        p.frameRate === rec.frameRate &&
        p.videoBitsPerSecond === rec.videoBitsPerSecond
      );
    }) ?? 'low'
  );
}

/** 固定音訊位元率（UI 不再提供選項） */
export const AUDIO_BITRATE = 192_000;

/**
 * 純音訊模式的位元率。錄影時音訊只是配角，96 kbps 會顯得吝嗇；
 * 但純音訊檔的體積就是全部，AAC 96 kbps 立體聲對人聲綽綽有餘。
 *
 * 維持立體聲而非強制單聲道：「純音訊」不等於「純人聲」，使用者可能是關掉畫面
 * 只錄一個分頁的音樂，強制 mono 會毀掉那個用途。
 */
export const AUDIO_ONLY_BITRATE = 96_000;

/** 目前 schema 版本：
 *  2 = 錄影倒數預設改為關閉；3 = 主題精簡為 system/light/dark；
 *  4 = 畫質改為三段預設、音訊位元率固定、倒數與「詢問儲存位置」移除（見 migrate） */
export const SCHEMA_VERSION = 4;

export const DEFAULT_SETTINGS: AppSettings = {
  schemaVersion: SCHEMA_VERSION,
  recording: {
    ...QUALITY_PRESETS.low,
    format: 'auto',
    mimeType: '',
    audioBitsPerSecond: AUDIO_BITRATE,
    timesliceMs: 2000,
    // 1.7.0 新增。既有安裝由 mergeWithDefaults 自動補 true，行為與升級前一致，
    // 因此不需要 schema 遷移（見 docs/design/audio-only-recording.md §4.2）
    video: { enabled: true },
    tabAudio: { enabled: true, gain: 1 },
    mic: {
      // 刻意維持關閉：開啟 + 尚未授權會讓使用者第一次錄影就吃到 MIC_FAILED 降級提示
      enabled: false,
      gain: 1,
      deviceId: null,
      processing: 'meeting',
    },
    destination: 'local',
    askWhereToSave: false, // 1.6.0 起固定關閉（直接落 Downloads，不再詢問）
    countdownSec: 0, // 1.6.0 起固定關閉（倒數功能已從 UI 移除）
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
    subfolder: 'BSOS Record',
    writeSidecar: false, // 預設不產生 .meta.json，需要 AI 分析的人再開
    openDriveAfterSave: false,
    driveAuthEnabled: false,
    uploadToDrive: false,
    driveLinks: [],
    activeDriveLink: null,
    driveFolderId: '',
    driveFolderName: '',
    aiDesktop: {
      enabled: false,
      baseUrl: '',
      folderId: '',
      folderName: '',
      kbName: '',
    },
  },
  ui: {
    theme: 'system',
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

/** 一次性 schema 遷移（fail-soft：落盤失敗只代表下次重跑，結果相同）。
 *  v1 → v2：錄影倒數預設改為關閉——僅遷移「仍等於舊預設 3 秒」的既有安裝，
 *  使用者主動選過 0／5 秒的值不動；遷移後立即回寫 schemaVersion 當一次性旗標，
 *  之後使用者再主動打開倒數（3 秒）不會被重複覆蓋。 */
function migrate(s: AppSettings): AppSettings {
  if (s.schemaVersion >= SCHEMA_VERSION) return s;
  if (s.schemaVersion < 2 && s.recording.countdownSec === 3) {
    s.recording.countdownSec = 0;
  }
  if (s.schemaVersion < 3) {
    // v3：六色主題 → system/light/dark。淺色系（light/capy/sakura）歸 light、
    // 深色系（dark/ocean/forest）歸 dark；未知值回退 system（容錯）。
    const legacy = s.ui.theme as string;
    s.ui.theme =
      legacy === 'light' || legacy === 'capy' || legacy === 'sakura' ? 'light'
      : legacy === 'dark' || legacy === 'ocean' || legacy === 'forest' ? 'dark'
      : legacy === 'system' ? 'system'
      : 'system';
  }
  if (s.schemaVersion < 4) {
    // v4：自由參數 → 三段畫質預設。就近對應（比影像位元率最接近的檔位），
    // 原本選 8/12/16 Mbps 的落到 high、4 Mbps 落到 medium，不會無聲降到最低。
    const nearest = QUALITY_IDS.reduce((best, id) =>
      Math.abs(QUALITY_PRESETS[id].videoBitsPerSecond - s.recording.videoBitsPerSecond) <
      Math.abs(QUALITY_PRESETS[best].videoBitsPerSecond - s.recording.videoBitsPerSecond)
        ? id
        : best,
    );
    Object.assign(s.recording, QUALITY_PRESETS[nearest]);
    s.recording.audioBitsPerSecond = AUDIO_BITRATE;
    s.recording.countdownSec = 0;
    s.recording.askWhereToSave = false;
  }
  s.schemaVersion = SCHEMA_VERSION;
  void chrome.storage.local.set({ [KEY]: s }).catch(() => {});
  return s;
}

/**
 * 是否至少成功讀過一次 storage。
 *
 * 這是「不要弄丟使用者設定」的關鍵旗標：loadSettings 永不 throw，讀失敗時
 * 回傳的是**預設值**而不是使用者的資料。popup 拿到那份預設值後，只要使用者
 * 動了任何一個開關，saveSettings 就會把整包預設值寫回去——已連好的
 * Client ID／Secret、AI Desktop 歸檔資料夾、儲存位置全部被蓋掉。
 * 因此讀失敗時一律禁止寫入：寧可這次設定不生效，也不能刪掉既有設定。
 *
 * 注意判斷的是「讀取沒有拋錯」，不是「有讀到資料」——全新安裝讀到 undefined
 * 也算成功，否則第一次使用就存不了設定。
 */
let storageReadOk = false;

/** 給呼叫端判斷「現在的設定是真的，還是讀失敗後的預設值」 */
export function settingsReadOk(): boolean {
  return storageReadOk;
}

export async function loadSettings(): Promise<AppSettings> {
  try {
    let res = await chrome.storage.local.get(KEY);
    storageReadOk = true;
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
    return migrate(mergeWithDefaults(res[KEY]));
  } catch (e) {
    log.warn('loadSettings failed, using defaults', e);
    return structuredClone(DEFAULT_SETTINGS);
  }
}

/** @returns 是否真的寫入成功（false = 被守門擋下或寫入失敗，呼叫端可提示使用者） */
export async function saveSettings(settings: AppSettings): Promise<boolean> {
  if (!storageReadOk) {
    // 手上這份極可能是讀失敗後的預設值，寫回去等於清空使用者的既有設定
    log.error('saveSettings blocked — settings were never read successfully');
    return false;
  }
  try {
    // 容錯：超量連結直接截斷，避免寫入失敗
    settings.archive.driveLinks = settings.archive.driveLinks.slice(0, MAX_DRIVE_LINKS);
    await chrome.storage.local.set({ [KEY]: settings });
    return true;
  } catch (e) {
    log.warn('saveSettings failed', e);
    return false;
  }
}
