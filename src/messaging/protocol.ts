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

export type Target = 'background' | 'offscreen' | 'popup';

/** ---- background 收的訊息 ---- */
export interface BackgroundRequests {
  'session/start': {
    payload: {
      streamId: string;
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
    };
  };
  /** 儲存（加密）/清除（null）使用者自己的 client ID */
  'drive/setClientId': { payload: { clientId: string | null }; response: void };
  'orphan/list': { payload: void; response: OrphanFile[] };
  'orphan/export': { payload: { name: string }; response: void };
  'orphan/delete': { payload: { name: string }; response: void };
}

/** ---- offscreen 收的訊息 ---- */
export interface OffscreenRequests {
  'rec/start': {
    payload: { streamId: string; config: RecordingConfig; fileName: string };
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
