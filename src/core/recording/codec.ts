/**
 * Codec / 容器格式偵測與 fallback。
 * 在「開始錄製前」就決定好 mimeType，不會錄到一半才失敗。
 * 使用者偏好的格式不支援時，退回 WEBM_CHAIN 並以 degraded 回報。
 */
import type { RecordingFormat } from '@/core/session/types';
import { AppError } from '@/shared/errors';

/** WebM fallback 鏈：優先硬體友善的 h264，依序退到 vp9 / vp8 / 通用 webm */
const WEBM_CHAIN: readonly string[] = [
  'video/webm;codecs=h264,opus',
  'video/webm;codecs=avc1,opus',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

/**
 * MP4 候選**強制 AAC 音訊**：瀏覽器可能把 Opus 塞進 MP4，
 * 但多數剪輯軟體（Premiere / After Effects）讀不了 MP4+Opus——
 * 寧可退到 WebM，也不輸出剪輯軟體打不開的 MP4。
 */
const MP4_H264_CHAIN: readonly string[] = [
  'video/mp4;codecs=avc1.640028,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4;codecs=h264,aac',
];

const FORMAT_CANDIDATES: Record<RecordingFormat, readonly string[]> = {
  // 自動 = MP4（H.264+AAC）優先：剪輯軟體相容性最佳，不支援才退 WebM
  auto: [...MP4_H264_CHAIN, ...WEBM_CHAIN],
  'mp4-h264': MP4_H264_CHAIN,
  'mp4-hevc': [
    'video/mp4;codecs=hvc1.1.6.L120.b0,mp4a.40.2',
    'video/mp4;codecs=hev1.1.6.L120.b0,mp4a.40.2',
  ],
  'webm-vp9': ['video/webm;codecs=vp9,opus'],
  'webm-vp8': ['video/webm;codecs=vp8,opus'],
  'webm-h264': ['video/webm;codecs=h264,opus', 'video/webm;codecs=avc1,opus'],
  'webm-av1': ['video/webm;codecs=av01.0.08M.08,opus', 'video/webm;codecs=av1,opus'],
};

function firstSupported(candidates: readonly string[]): string | null {
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      /* 個別偵測失敗繼續嘗試下一個 */
    }
  }
  return null;
}

/** UI 用：此格式在當前瀏覽器是否可用 */
export function isFormatSupported(format: RecordingFormat): boolean {
  return firstSupported(FORMAT_CANDIDATES[format]) !== null;
}

/**
 * 依偏好挑選 mimeType。
 * @returns fellBack = true 表示偏好格式不支援、已退回通用鏈
 */
export function pickMimeType(format: RecordingFormat = 'auto'): { mimeType: string; fellBack: boolean } {
  const preferred = firstSupported(FORMAT_CANDIDATES[format]);
  if (preferred) return { mimeType: preferred, fellBack: false };
  if (format !== 'auto') {
    const fallback = firstSupported(WEBM_CHAIN);
    if (fallback) return { mimeType: fallback, fellBack: true };
  }
  throw new AppError('CODEC_UNSUPPORTED', `no supported mimeType for format=${format}`);
}

export function fileExtensionFor(mimeType: string): 'mp4' | 'webm' {
  return mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
}
