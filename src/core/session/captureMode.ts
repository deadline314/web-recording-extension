/**
 * 三個擷取來源（分頁影像／分頁音訊／麥克風）的組合判定——單一事實來源。
 *
 * 刻意獨立成模組而不是散在各處寫 `!video.enabled && !tabAudio.enabled`：
 * popup 要用它決定「開始錄製」能不能按、background 要用它決定要不要取 streamId、
 * RecordingSession 要用它決定要不要取分頁串流。同一組條件散在三個地方，
 * 日後加第四個來源時必然會漏改其中一個。
 *
 * 純函式、零 import、零副作用，任何 context 都可以安全引用。
 */
import type { RecordingConfig } from './types';

/** 只取這三個開關，呼叫端不必湊出完整的 RecordingConfig */
export type SourceToggles = Pick<RecordingConfig, 'video' | 'tabAudio' | 'mic'>;

/**
 * - `video`    影像有開 → 輸出影片（音訊可有可無，全關就是無聲影片）
 * - `audio`    影像關、分頁音訊開 → 純音訊，但仍需要 tabCapture 取分頁聲音
 * - `mic-only` 影像與分頁音訊都關 → 純音訊，完全不需要 tabCapture
 * - `none`     三個全關 → 不是合法的錄製組合
 */
export type CaptureMode = 'video' | 'audio' | 'mic-only' | 'none';

export function captureModeOf(s: SourceToggles): CaptureMode {
  if (s.video.enabled) return 'video';
  if (s.tabAudio.enabled) return 'audio';
  if (s.mic.enabled) return 'mic-only';
  return 'none';
}

/** 是否為純音訊輸出（.m4a）。注意 `none` 不算——它根本不該開始錄製 */
export function isAudioOnly(s: SourceToggles): boolean {
  const mode = captureModeOf(s);
  return mode === 'audio' || mode === 'mic-only';
}

/**
 * 是否需要 `chrome.tabCapture` 的 streamId。
 * 只有純麥克風模式不需要——連帶不需要分頁擷取權限，受限頁面（chrome://）也能錄。
 */
export function needsTabStream(s: SourceToggles): boolean {
  return s.video.enabled || s.tabAudio.enabled;
}

/** 至少選了一個來源；false = 「開始錄製」必須 disabled（錄了也是空檔案） */
export function hasAnySource(s: SourceToggles): boolean {
  return captureModeOf(s) !== 'none';
}

/**
 * 影像有開、但兩個音訊來源都關 = 無聲影片。
 * 這是**合法但可能非本意**的組合，UI 沿用既有的「按兩次確認」而不是直接擋掉。
 */
export function isSilentVideo(s: SourceToggles): boolean {
  return s.video.enabled && !s.tabAudio.enabled && !s.mic.enabled;
}
