/**
 * 待機麥克風音量預覽的啟用規則。
 *
 * 抽成純函式的理由：這條規則的唯一重點是「使用者沒有明確要求時，絕對不開麥克風」。
 * 待機時自動開麥克風會讓 macOS 的 Continuity Microphone（iPhone）跳出收音提示——
 * 使用者只是打開 popup，並沒有要錄音。規則放在 $effect 裡就測不到，退化了也沒人會發現。
 *
 * `requested` 以外的條件是「現在適不適合開」：不成立就放掉裝置，恢復了再自動接回去
 * （測試 → 進設定頁換裝置 → 回主畫面繼續測試，不用重按）。按下測試這個意圖本身
 * 只活在一次 popup 開啟期間，關掉再開一律從關閉開始。
 *
 * 設計與驗證紀錄見 docs/design/mic-standby-preview.md。
 */

/** popup 的三個畫面。主畫面以外都看不到音量條，也就不該持有麥克風。 */
export type PopupView = 'main' | 'settings' | 'reminder';

export interface MicPreviewInputs {
  /** 使用者是否按下了「測試麥克風音量」（不持久化：每次打開 popup 都從關閉開始） */
  requested: boolean;
  /** popup 目前顯示的畫面 */
  view: PopupView;
  /** 錄製中／忙碌中不可改設定 */
  canEditConfig: boolean;
  /** 「麥克風」有沒有勾選 */
  micEnabled: boolean;
  /** 麥克風權限是否已授權 */
  micGranted: boolean;
}

/** 現在該不該開著麥克風做音量預覽 */
export function wantsMicPreview(input: MicPreviewInputs): boolean {
  return (
    input.requested &&
    input.view === 'main' &&
    input.canEditConfig &&
    input.micEnabled &&
    input.micGranted
  );
}
