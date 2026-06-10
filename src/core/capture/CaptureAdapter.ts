/**
 * 擷取層抽象：跨瀏覽器擴充點。
 * Chrome 走 tabCapture + offscreen；未來 Firefox 補一個 adapter 即可，
 * 核心錄製/音訊/存檔邏輯完全不動。
 */
import type { MicConfig, RecordingConfig } from '@/core/session/types';

export interface CaptureCapabilities {
  /** 是否支援以 streamId 擷取分頁 */
  tabCapture: boolean;
  /** 是否支援 Document Picture-in-Picture 預覽 */
  documentPip: boolean;
}

export interface CaptureAdapter {
  capabilities(): CaptureCapabilities;

  /**
   * 以 streamId 取得分頁影音串流（在 offscreen context 呼叫）。
   * 失敗 throw AppError('CAPTURE_FAILED')。
   */
  acquireTabStream(streamId: string, config: RecordingConfig): Promise<MediaStream>;

  /**
   * 取得麥克風串流。失敗 throw AppError('MIC_FAILED')，
   * 呼叫端應降級處理而非中斷流程。
   */
  acquireMicStream(config: MicConfig): Promise<MediaStream>;

  /** 冪等釋放所有 track */
  releaseAll(): void;
}
