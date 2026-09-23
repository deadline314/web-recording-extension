/**
 * 跨 context 訊息協定（discriminated union）。
 * 路由規則：每則訊息帶 target，各 context 只處理自己的 target。
 * popup ↔ background ↔ offscreen 三方都走同一條 bus。
 */
import type {
  MeetingMeta,
  OrphanFile,
  RecordingConfig,
  RecordingResult,
  RecordingStats,
  SessionSnapshot,
} from '@/core/session/types';
import type { SerializedError } from '@/shared/errors';
import type { DriveEntry, DriveEntryPage, ListId } from '@/core/storage/drive/driveEntries';

export type Target = 'background' | 'offscreen' | 'popup';

/** 連線狀態常駐快取（background 維護，popup 只讀；DESIGN.md §3.2） */
export type DriveConnState = 'ok' | 'expired' | 'off';
export type AiDesktopConnState = 'ok' | 'down' | 'off';
export interface ConnectionStatus {
  drive: DriveConnState;
  aiDesktop: AiDesktopConnState;
  /** 最近一次實際檢查的時間（epoch ms；0 = 尚未檢查過） */
  checkedAt: number;
}

/** 補送佇列水位（badge 與 popup「⏳ 待補上傳」顯示用） */
export interface QueueStatus {
  pendingUploads: number;
  pendingIngests: number;
}

/** ---- background 收的訊息 ---- */
export interface BackgroundRequests {
  'session/start': {
    payload: {
      /** 分頁擷取 streamId；純麥克風模式不需要擷取分頁，為 null */
      streamId: string | null;
      tabId: number;
      tabTitle: string;
      config: RecordingConfig;
      /** 會議歸檔中繼資料（archive 功能關閉時為 null） */
      meta: MeetingMeta | null;
      /** 使用者自訂檔名（不含時間戳與副檔名；null = 用分頁標題） */
      fileBaseName: string | null;
    };
    response: void;
  };
  'session/stop': { payload: void; response: void };
  'session/pause': { payload: void; response: void };
  'session/resume': { payload: void; response: void };
  'session/cancelCountdown': { payload: void; response: void };
  'session/getState': { payload: void; response: SessionSnapshot };
  'session/ackError': { payload: void; response: void };
  /** offscreen → background：錄製完成（含自動停止） */
  'rec/finalized': {
    payload: { blobUrl: string; result: RecordingResult };
    response: void;
  };
  /** offscreen → background：fatal，已盡力救援 */
  'rec/fatal': {
    payload: { error: SerializedError; salvaged: boolean };
    response: void;
  };
  'rec/stats': { payload: RecordingStats; response: void };
  /** 孤兒檔操作（background 轉派給 offscreen 或直接處理） */
  /** 分頁音量預覽（idle 時）：background 負責確保 offscreen 存在後轉送 */
  'preview/startTab': { payload: { streamId: string }; response: void };
  'preview/stop': { payload: void; response: void };
  /** Drive OAuth：互動式連結帳號 */
  'drive/connect': { payload: void; response: { email: string | null } };
  /** Drive OAuth：靜默查詢狀態（不洩漏完整 client ID，只回尾碼） */
  'drive/status': {
    payload: void;
    response: {
      configured: boolean;
      connected: boolean;
      email: string | null;
      hasCustomId: boolean;
      customTail: string | null;
      /** 是否已存自訂 client secret（有 → code flow + refresh token 長效授權） */
      hasCustomSecret: boolean;
      /** 是否已持有 refresh token（UI 顯示「長效授權已啟用」） */
      hasRefreshToken: boolean;
    };
  };
  /** 儲存（加密）/清除（null）使用者自己的 client ID */
  'drive/setClientId': { payload: { clientId: string | null }; response: void };
  /** 儲存（加密）/清除（null）選填的 client secret（啟用 refresh token 長效授權） */
  'drive/setClientSecret': { payload: { clientSecret: string | null }; response: void };
  /**
   * Drive 歸檔資料夾瀏覽器：列出一層（分頁）。
   * parent 是資料夾 id（我的雲端硬碟根＝'root'、共用雲端硬碟根＝drive id），
   * 或兩個清單層之一（共用雲端硬碟清單／與我共用）。driveId：父資料夾所在的共用雲端硬碟。
   */
  'drive/listChildren': {
    payload: { parent: string | ListId; driveId?: string | null; pageToken?: string | null };
    response: DriveEntryPage;
  };
  /** Drive：捷徑 → 目標資料夾（進入捷徑時才解析） */
  'drive/resolveShortcut': { payload: { targetId: string }; response: DriveEntry };
  /** Drive：在 parentId 底下建立資料夾（同名既有則沿用；省略＝我的雲端硬碟根） */
  'drive/createFolder': {
    payload: { name: string; parentId?: string };
    response: DriveEntry;
  };
  /** Drive：重新跳同意畫面取得完整 scope（DRIVE_SCOPE_UPGRADE 的出口；取消時既有授權不動） */
  'drive/reauthorize': { payload: void; response: void };
  /** AI Desktop：驗證網址＋取得「已連動 KB 的 Drive 資料夾」清單（token 由 background 取得） */
  'aidesktop/folders': {
    payload: { baseUrl: string };
    response: {
      email: string;
      folders: { kb_id: string; kb_name: string; folder_id: string; folder_name: string }[];
    };
  };
  /** AI Desktop：建立新資料夾（Drive folder＋KB 一次完成），回傳可直接選用的項目 */
  'aidesktop/createFolder': {
    payload: { baseUrl: string; name: string };
    response: { kb_id: string; kb_name: string; folder_id: string; folder_name: string };
  };
  /** 連線狀態快取查詢（毫秒級，只讀快取、不觸發任何網路檢查） */
  'status/get': { payload: void; response: ConnectionStatus };
  /** 補送佇列水位查詢（上傳佇列＋ingest 佇列） */
  'queue/status': { payload: void; response: QueueStatus };
  /** 觸發補上傳（popup 開啟時呼叫；interactive 允許跳 OAuth 授權）——fire-and-forget，立即回應 */
  'queue/drain': { payload: { interactive: boolean }; response: void };
  'orphan/list': { payload: void; response: OrphanFile[] };
  'orphan/export': { payload: { name: string }; response: void };
  'orphan/delete': { payload: { name: string }; response: void };
}

/** ---- offscreen 收的訊息 ---- */
export interface OffscreenRequests {
  'rec/start': {
    payload: { streamId: string | null; config: RecordingConfig; fileName: string };
    response: { degraded: string[] };
  };
  'rec/stop': { payload: { reason: string | null }; response: void };
  'rec/pause': { payload: void; response: void };
  'rec/resume': { payload: void; response: void };
  'rec/ping': { payload: void; response: 'pong' };
  /** 分頁音量預覽：純音訊取樣＋回放，不寫檔不編碼 */
  'preview/startTab': { payload: { streamId: string }; response: void };
  'preview/stop': { payload: void; response: void };
  /** 匯出完成後清理：revoke blob URL、刪 OPFS 暫存 */
  'rec/cleanup': { payload: { blobUrl: string; fileName: string }; response: void };
  'audio/setGain': { payload: { source: 'tab' | 'mic'; value: number }; response: void };
  'orphan/makeUrl': { payload: { name: string }; response: { blobUrl: string } };
}

/** ---- popup 收的廣播（fire-and-forget） ---- */
export interface PopupBroadcasts {
  'session/update': { payload: SessionSnapshot; response: void };
  /** 連線狀態／佇列變化推播（popup 開著時即時更新狀態燈，關著時靜默丟棄） */
  'status/update': { payload: { connection: ConnectionStatus; queue: QueueStatus }; response: void };
}

export type RequestMapOf<T extends Target> = T extends 'background'
  ? BackgroundRequests
  : T extends 'offscreen'
    ? OffscreenRequests
    : PopupBroadcasts;

/** 線上傳輸的封包格式 */
export interface Envelope {
  __wre: true;
  target: Target;
  type: string;
  payload: unknown;
}

export interface WireResponse {
  ok: boolean;
  data?: unknown;
  error?: SerializedError;
}

/** 音量推送 Port 名稱（offscreen → popup，~20Hz） */
export const LEVELS_PORT = 'audio-levels';

export interface LevelsMessage {
  tab: number; // 0~1
  mic: number; // 0~1
}
