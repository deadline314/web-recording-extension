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

/**
 * 純音訊候選鏈（關閉分頁影像時使用）。
 *
 * 首選 AAC-in-MP4（`.m4a`）：所有剪輯／轉錄工具都吃，Windows 也認得副檔名。
 * 實測 Chrome 支援 `audio/mp4;codecs=mp4a.40.2`；不支援時退 Opus-in-WebM。
 *
 * 這裡不提供 MP3——瀏覽器沒有 MP3 編碼器（MediaRecorder 與 WebCodecs 皆無），
 * 詳見 docs/design/audio-only-recording.md §3。
 */
const AUDIO_CHAIN: readonly string[] = [
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/webm;codecs=opus',
  'audio/webm',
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

/**
 * 純音訊模式的 mimeType。
 * 使用者的錄影格式偏好（`RecordingFormat`）在這裡刻意被忽略——那是影片容器的偏好，
 * 對音訊沒有意義，把它硬套過來只會產生「選了 webm-av1 卻拿到 m4a」的困惑。
 *
 * @returns fellBack = true 表示連 AAC-in-MP4 都不支援、已退到 WebM/Opus
 */
export function pickAudioMimeType(): { mimeType: string; fellBack: boolean } {
  const picked = firstSupported(AUDIO_CHAIN);
  if (!picked) throw new AppError('CODEC_UNSUPPORTED', 'no supported audio-only mimeType');
  return { mimeType: picked, fellBack: !picked.startsWith('audio/mp4') };
}

/** 是否為純音訊容器（決定副檔名、位元率、要不要取 video track） */
export function isAudioMimeType(mimeType: string): boolean {
  return mimeType.startsWith('audio/');
}

/**
 * 去掉 codecs 等參數，只留 `type/subtype`。
 *
 * 錄製用的 mimeType 帶著 `;codecs=…`（MediaRecorder 需要），但那是「怎麼編碼」的
 * 資訊；當它要當成**存下來的檔案的 mimeType**（Google Drive 的檔案屬性、
 * AI Desktop ingest 的 mime_type）時，參數只會讓對方的白名單比對失敗。
 */
export function baseMimeType(mimeType: string): string {
  return mimeType.split(';')[0]?.trim() ?? mimeType;
}

export function fileExtensionFor(mimeType: string): 'mp4' | 'webm' | 'm4a' {
  if (mimeType.startsWith('audio/mp4')) return 'm4a';
  if (mimeType.startsWith('video/mp4')) return 'mp4';
  return 'webm'; // audio/webm 與 video/webm 共用；容器相同，副檔名也相同
}

/**
 * 是否需要 fMP4 時長修補。
 * 音訊與影片的 MP4 都是 fragmented（moov duration 為 0），同一支 patch 通用。
 */
export function needsMp4DurationPatch(mimeType: string): boolean {
  return mimeType.startsWith('video/mp4') || mimeType.startsWith('audio/mp4');
}
