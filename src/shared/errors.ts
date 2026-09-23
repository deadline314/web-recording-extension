/**
 * 統一錯誤碼與錯誤型別。
 * 所有跨 context 傳遞的錯誤都序列化為 { code, message }，
 * UI 依 code 顯示使用者可讀訊息（見 ERROR_MESSAGES）。
 */

export type ErrCode =
  | 'INVALID_STATE'
  | 'CAPTURE_FAILED'
  | 'RESTRICTED_PAGE'
  | 'MIC_FAILED'
  | 'CODEC_UNSUPPORTED'
  | 'OPFS_OPEN_FAILED'
  | 'OPFS_WRITE_FAILED'
  | 'OPFS_QUOTA'
  | 'WRITE_BACKPRESSURE'
  | 'RECORDER_ERROR'
  | 'OFFSCREEN_DEAD'
  | 'EXPORT_FAILED'
  | 'DRIVE_NOT_CONFIGURED'
  | 'DRIVE_AUTH_FAILED'
  | 'DRIVE_UPLOAD_FAILED'
  /** 資料夾（或捷徑的目標）已不存在，或使用者已沒有存取權限 */
  | 'DRIVE_TARGET_UNAVAILABLE'
  /** 授權的 scope 不足以瀏覽使用者的資料夾（1.7.0 期間連結的帳號），需要重新授權一次 */
  | 'DRIVE_SCOPE_UPGRADE'
  | 'TAB_CLOSED'
  | 'SILENCE_TIMEOUT'
  | 'MEETING_ENDED'
  | 'TIMEOUT'
  | 'NO_RESPONSE'
  | 'NO_HANDLER'
  | 'NOT_IMPLEMENTED'
  | 'UNKNOWN';

/**
 * 「自動停止」類的代碼：檔案已完整存檔，只是不是使用者按停止的。
 * 語氣是提示不是錯誤，UI 據此套黃色橫幅而非紅色。新增自動停止原因時加進這裡即可。
 */
export const AUTO_STOP_CODES: readonly ErrCode[] = ['TAB_CLOSED', 'SILENCE_TIMEOUT', 'MEETING_ENDED'];

export function isAutoStopCode(code: string): boolean {
  return AUTO_STOP_CODES.includes(code as ErrCode);
}

export class AppError extends Error {
  // 一般欄位而非 constructor parameter property：後者是需要轉譯的 TS 專屬語法，
  // 會讓這個模組沒辦法被 Node 的 type stripping 直接載入（selfcheck 要讀它）。
  readonly code: ErrCode;

  constructor(code: ErrCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'AppError';
  }
}

export interface SerializedError {
  code: ErrCode;
  message: string;
}

/** 任意 thrown 值 → 可序列化錯誤（容錯：永不再 throw） */
export function serializeError(e: unknown): SerializedError {
  if (e instanceof AppError) return { code: e.code, message: e.message };
  if (e instanceof Error) return { code: 'UNKNOWN', message: `${e.name}: ${e.message}` };
  return { code: 'UNKNOWN', message: String(e) };
}
