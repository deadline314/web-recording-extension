/**
 * 麥克風處理模式 → getUserMedia constraints。
 * popup 預覽與 offscreen 錄製共用同一組參數，保證「預覽看到的＝錄進去的」。
 *
 * 背景：未指定時 Chrome 預設全開（降噪+回音消除+自動增益），會把麥克風
 * 當成通訊用途處理，導致音色悶、動態被壓——這是錄音音質差的常見主因。
 */
import type { MicProcessingMode } from '@/core/session/types';
import type { DictKey } from '@/shared/i18n';

export const MIC_PROCESSING_OPTIONS: {
  value: MicProcessingMode;
  labelKey: DictKey;
  hintKey: DictKey;
}[] = [
  { value: 'meeting', labelKey: 'micModeMeeting', hintKey: 'micModeMeetingHint' },
  { value: 'natural', labelKey: 'micModeNatural', hintKey: 'micModeNaturalHint' },
  { value: 'raw', labelKey: 'micModeRaw', hintKey: 'micModeRawHint' },
];

export function micProcessingConstraints(mode: MicProcessingMode): MediaTrackConstraints {
  switch (mode) {
    case 'meeting':
      return { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    case 'natural':
      return { echoCancellation: false, noiseSuppression: true, autoGainControl: false };
    case 'raw':
      return {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
        sampleRate: { ideal: 48000 },
      };
  }
}
