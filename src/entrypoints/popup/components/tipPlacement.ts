/**
 * InfoTip 氣泡的定位純函式（不碰 DOM；`npm run selfcheck` 直接載入測試，所以沒有任何 import）。
 *
 * 規則：
 * - 預設放在錨點下方、左緣對齊；右邊放不下就往左收，永遠留在視窗內。
 * - 下方放不下而上方放得下 → 翻到上方。
 * - 上下都放不下 → 貼視窗頂邊，至少完整看得到開頭。
 * - 錨點整個離開視窗（捲走了）→ 回 null，呼叫端收起氣泡。
 *
 * 取代的舊做法：氣泡用 position:absolute 掛在 ⓘ 旁邊、靠左或靠右由呼叫端寫死。
 * 「靠右」的氣泡放在窄標籤（Client ID）旁時會往左超出 popup 邊緣；
 * 放在畫面底部時會超出底邊。位置應該由「實際量到的空間」決定，不是由呼叫端猜。
 */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TipPlacementInput {
  /** 錨點（ⓘ 圖示）的 viewport 座標 */
  anchor: Rect;
  /** 氣泡實際尺寸；還沒量到（第一次渲染前）可給 0，只做水平定位 */
  bubble: { width: number; height: number };
  viewport: { width: number; height: number };
  /** 氣泡與錨點的間距 */
  gap?: number;
  /** 氣泡與視窗邊緣的最小距離 */
  margin?: number;
}

export interface TipPlacement {
  x: number;
  y: number;
  /** true＝翻到錨點上方 */
  above: boolean;
}

export const TIP_GAP = 6;
export const TIP_MARGIN = 8;

export function placeTip(input: TipPlacementInput): TipPlacement | null {
  const { anchor: a, bubble, viewport } = input;
  const gap = input.gap ?? TIP_GAP;
  const margin = input.margin ?? TIP_MARGIN;

  // 錨點完全在視窗外：沒有東西可以對齊，收起
  if (a.bottom <= 0 || a.top >= viewport.height || a.right <= 0 || a.left >= viewport.width) return null;

  const w = Math.max(0, bubble.width);
  const h = Math.max(0, bubble.height);

  // 水平：左緣對齊錨點；超出右緣往左收；再不行貼左邊界
  let x = a.left;
  if (x + w + margin > viewport.width) x = viewport.width - w - margin;
  if (x < margin) x = margin;

  // 垂直：下方優先；放不下且上方放得下就翻；都不行貼頂
  const below = a.bottom + gap;
  if (h === 0 || below + h + margin <= viewport.height) return { x, y: below, above: false };

  const aboveY = a.top - gap - h;
  if (aboveY >= margin) return { x, y: aboveY, above: true };

  return { x, y: margin, above: false };
}
