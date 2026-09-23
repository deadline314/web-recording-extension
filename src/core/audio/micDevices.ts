/**
 * 麥克風裝置清單 → 使用者看得到的三種狀態。
 *
 * 為什麼要分三種：原本只用「讀不讀得到裝置名稱」判斷有沒有授權，但**機器上根本沒有
 * 麥克風時也讀不到名稱**。兩種情況混在一起的結果是一台沒有麥克風的電腦會看到
 * 「授權麥克風」按鈕，按下去授權完回來還是一樣——因為問題不是權限。
 *
 * 瀏覽器的行為（Chrome）：
 * - 沒授權但有裝置 → 清單裡有 audioinput，但 label 與 deviceId 都是空字串
 * - 沒有任何裝置   → 清單裡完全沒有 audioinput
 * - 已授權         → label 有值
 */

export type MicAccess =
  /** 有裝置也有授權：可以選裝置、可以測試、可以錄 */
  | 'granted'
  /** 有裝置但沒授權：引導去授權 */
  | 'blocked'
  /** 找不到任何輸入裝置：授權也沒用，要先接上麥克風 */
  | 'none';

export interface MicDeviceState {
  access: MicAccess;
  /** 可以放進下拉選單的裝置（已去掉 OS 別名與重複的實體裝置）；未授權時為空陣列 */
  devices: MediaDeviceInfo[];
}

/** OS 的「預設／通訊」別名：指向的其實是清單裡另一台裝置，選它只會讓人困惑 */
const OS_ALIASES = new Set(['default', 'communications']);

export function micDeviceState(devices: readonly MediaDeviceInfo[]): MicDeviceState {
  const inputs = devices.filter((d) => d.kind === 'audioinput');
  if (inputs.length === 0) return { access: 'none', devices: [] };
  if (!inputs.some((d) => d.label !== '')) return { access: 'blocked', devices: [] };

  // 去重：先濾掉 OS 別名與沒有 id 的佔位項，再以 groupId 去掉同一台實體裝置的重複
  const seen = new Set<string>();
  const selectable = inputs.filter((d) => {
    if (!d.deviceId || OS_ALIASES.has(d.deviceId)) return false;
    const key = d.groupId || d.label || d.deviceId;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { access: 'granted', devices: selectable };
}
