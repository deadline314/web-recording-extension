/** 錄製會話共用型別（純型別，無執行期依賴） */

export type SessionState =
  | 'idle'
  | 'countdown'
  | 'recording'
  | 'paused'
  | 'stopping'
  | 'saving'
  | 'error';

export interface AudioSourceConfig {
  /** 是否混入錄製檔 */
  enabled: boolean;
  /** 0 ~ 2，1 = 原音量 */
  gain: number;
}

/** 分頁影像來源。目前只有開關，獨立成介面是為了日後加欄位（裁切、游標）不動呼叫端 */
export interface VideoSourceConfig {
  /** false = 純音訊模式，輸出 .m4a 而非 .mp4 */
  enabled: boolean;
}

/** 麥克風音訊處理模式 */
export type MicProcessingMode = 'meeting' | 'natural' | 'raw';

export interface MicConfig extends AudioSourceConfig {
  deviceId: string | null;
  /** meeting=降噪+回音消除+自動增益；natural=僅降噪；raw=無處理最高音質 */
  processing: MicProcessingMode;
}

/** 錄影輸出格式（容器 + codec 偏好） */
export type RecordingFormat =
  | 'auto'
  | 'mp4-h264'
  | 'mp4-hevc'
  | 'webm-vp9'
  | 'webm-vp8'
  | 'webm-h264'
  | 'webm-av1';

export interface RecordingConfig {
  width: number;
  height: number;
  frameRate: number;
  /** 輸出格式偏好；不支援時自動 fallback 並回報 degraded */
  format: RecordingFormat;
  /** 開始錄製時由 UI 解析出的實際 mimeType（'' = 由 offscreen 自行挑選） */
  mimeType: string;
  /** bps；0 = 交給瀏覽器決定 */
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
  timesliceMs: number;
  video: VideoSourceConfig;
  tabAudio: AudioSourceConfig;
  mic: MicConfig;
  destination: 'local' | 'drive';
  /** 下載時詢問儲存位置 */
  askWhereToSave: boolean;
  countdownSec: number;
}

export interface RecordingStats {
  bytesWritten: number;
  durationMs: number;
  /** 降級提示，例如 MIC_FAILED */
  degraded: string[];
}

export interface RecordingResult {
  fileName: string;
  sizeBytes: number;
  durationMs: number;
  /** 自動停止原因（正常停止為 null） */
  autoStopReason: string | null;
  /** Drive 上傳成功後的 webViewLink（未上傳為 undefined/null） */
  driveLink?: string | null;
  /** Drive 上傳失敗已排入補上傳佇列（OPFS 暫存保留，連線恢復後自動重傳） */
  uploadQueued?: boolean;
  /** AI Desktop 回流（一次設定後自動）：轉錄已排入＋配對到的原始會議資訊 */
  aiDesktop?: {
    queued: boolean;
    matchedTitle: string | null;
    tags: string[];
  } | null;
}

/** 會議歸檔中繼資料（可選） */
export interface MeetingMeta {
  meetingId: string;
  project: string;
  tags: string[];
}

export interface OrphanFile {
  name: string;
  sizeBytes: number;
  lastModified: number;
}

/** popup 查詢用的完整快照 */
export interface SessionSnapshot {
  state: SessionState;
  stats: RecordingStats | null;
  countdownRemaining: number | null;
  recordingTab: { id: number; title: string } | null;
  lastError: { code: string; message: string } | null;
  lastResult: RecordingResult | null;
  /** Drive 上傳進度 0~1（未在上傳時為 null） */
  uploadProgress: number | null;
}
