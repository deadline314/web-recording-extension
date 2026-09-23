<script lang="ts">
  /**
   * 說明用的 ⓘ 圖示 + hover／focus 氣泡。
   *
   * 取代 App.svelte 原本的純 CSS `.tip`（position:absolute + 呼叫端寫死靠左／靠右），
   * 那個做法有兩個 bug（docs/design/drive-folder-browser.md §3）：
   *
   * 1. 超出畫面：靠右的氣泡放在窄標籤（如 Client ID）旁會往左超出 popup；底部的 ⓘ
   *    氣泡會超出底邊。→ 改 position:fixed，依量到的空間決定位置（tipPlacement.ts）。
   *    fixed 的另一個好處：不會把 popup 的內容高度撐大。absolute 氣泡會，而 Chrome
   *    popup 的高度跟著內容走——氣泡一出現 popup 就變高／冒出捲軸、版面位移，
   *    滑鼠下的 ⓘ 被移走，氣泡隨即消失。
   * 2. 滑鼠放上去就馬上消失：圖示只有 12×12px，CSS :hover 一離開就收。停在圖示邊緣時
   *    一兩個像素的抖動就離開熱區。→ 熱區放大到 24×24（透明內距＋等量負外距，
   *    版面位置不變），離開後 HIDE_DELAY_MS 才收，這段時間內回到錨點就取消。
   *
   * 捲動／視窗變動時「跟著錨點重新定位」而不是關閉；錨點真的離開視窗才收起。
   */
  import { onDestroy, untrack } from 'svelte';
  import { placeTip } from './tipPlacement';

  /** 離開錨點後延遲關閉的寬限：夠吸收邊緣抖動，又短到不會讓氣泡黏著不走 */
  const HIDE_DELAY_MS = 150;
  /** 還沒量到氣泡時的估計寬度（= CSS 的 max-width 上限） */
  const ESTIMATED_WIDTH = 250;

  let { text }: { text: string } = $props();

  let open = $state(false);
  let x = $state(0);
  let y = $state(0);
  let anchor = $state<HTMLElement | null>(null);
  let bubble = $state<HTMLElement | null>(null);

  /** 依錨點與氣泡的實際尺寸重算位置；錨點離開視窗就收起 */
  function place(): void {
    const el = anchor;
    if (!el) return;
    // clientWidth 而非 innerWidth：popup 內容超過 600px 出現捲軸時，捲軸那一條不可用
    const root = document.documentElement;
    const p = placeTip({
      anchor: el.getBoundingClientRect(),
      bubble: { width: bubble?.offsetWidth ?? ESTIMATED_WIDTH, height: bubble?.offsetHeight ?? 0 },
      viewport: { width: root.clientWidth, height: root.clientHeight },
    });
    if (!p) {
      open = false;
      return;
    }
    x = p.x;
    y = p.y;
  }

  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  function cancelHide(): void {
    clearTimeout(hideTimer);
    hideTimer = undefined;
  }
  function show(): void {
    cancelHide(); // 寬限期內回到錨點：取消關閉，不重開（避免氣泡閃一下）
    if (!anchor) return;
    open = true;
    place();
  }
  function hide(): void {
    cancelHide();
    hideTimer = setTimeout(() => {
      hideTimer = undefined;
      open = false;
    }, HIDE_DELAY_MS);
  }
  // 寬限期間元件被卸載（例如收起手風琴）：計時器不能留著改已卸載的狀態
  onDestroy(cancelHide);

  // 氣泡掛上後用真實尺寸校正一次（bubble 從 null 變成元素會重跑），
  // 之後捲動／視窗變動都在下一個 frame 重算——不關閉，只跟著錨點走。
  $effect(() => {
    if (!open) return;
    void bubble;
    untrack(place);
    let raf = 0;
    const follow = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(place);
    };
    window.addEventListener('scroll', follow, true);
    window.addEventListener('resize', follow);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
    };
  });
</script>

<!-- button 而非 span：滑鼠 hover 與鍵盤 focus 都看得到說明，螢幕閱讀器也讀得到 aria-label。
     它不執行任何動作，所以吃掉 click：在 <label> 裡才不會順手切到旁邊的勾選框，
     也不會冒泡到 window 把開著的下拉選單關掉。 -->
<button
  type="button"
  class="tip"
  bind:this={anchor}
  aria-label={text}
  onmouseenter={show}
  onmouseleave={hide}
  onfocus={show}
  onblur={hide}
  onclick={(e) => {
    e.preventDefault();
    e.stopPropagation();
  }}
>
  <svg class="info" width="12" height="12" aria-hidden="true"><use href="#cap-info"></use></svg>
</button>
{#if open}
  <span class="tip-body" role="tooltip" bind:this={bubble} style:left="{x}px" style:top="{y}px">{text}</span>
{/if}

<style>
  /* 熱區 24×24、圖示 12×12：6px 透明內距配 -6px 外距，版面位置與原本完全相同 */
  .tip {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    border: none;
    background: none;
    padding: 6px;
    margin: -6px;
    cursor: help;
    color: inherit;
    font: inherit;
    line-height: 0;
    border-radius: var(--radius-full);
  }
  .tip:focus-visible {
    outline: 2px solid #ff6262;
    outline-offset: -4px;
  }
  .info {
    display: block;
    color: var(--icon-info);
  }
  .tip-body {
    position: fixed;
    z-index: 1000;
    box-sizing: border-box;
    width: max-content;
    /* 任何語系、任何長度都不超出視窗：比 250px 或視窗（扣兩側 8px）還寬就換行 */
    max-width: min(250px, calc(100vw - 16px));
    padding: 8px 12px;
    border-radius: var(--radius-md);
    background: var(--bg);
    color: var(--fg);
    border: 1px solid var(--border);
    font-size: 12px;
    font-weight: 400;
    line-height: 1.5;
    text-align: left;
    /* 多行提示以 \n 傳入，這裡才排得開 */
    white-space: pre-line;
    overflow-wrap: anywhere;
    box-shadow: 0 8px 24px rgb(0 0 0 / 0.12), 0 2px 6px rgb(0 0 0 / 0.06);
    pointer-events: none;
  }
</style>
