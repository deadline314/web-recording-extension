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
  | 'TAB_CLOSED'
  | 'TIMEOUT'
  | 'NO_RESPONSE'
  | 'NO_HANDLER'
  | 'NOT_IMPLEMENTED'
  | 'UNKNOWN';

export class AppError extends Error {
  constructor(
    public readonly code: ErrCode,
    message: string,
  ) {
    super(message);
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
