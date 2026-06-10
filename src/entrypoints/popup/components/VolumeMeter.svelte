<script lang="ts">
  /**
   * 音量條：以 CSS transform 畫寬度（GPU 合成，不觸發 layout），
   * 值由父層以 ~20Hz 餵入，無需自己跑 rAF。
   */
  let { level = 0, active = true }: { level?: number; active?: boolean } = $props();

  const pct = $derived(Math.round(Math.min(1, Math.max(0, level)) * 100));
  const hue = $derived(level > 0.85 ? 0 : level > 0.6 ? 35 : 130); // 綠→橙→紅
</script>

<div class="meter" class:inactive={!active}>
  <div
    class="fill"
    style="transform: scaleX({pct / 100}); background: hsl({hue}, 75%, 50%);"
  ></div>
</div>

<style>
  .meter {
    height: 6px;
    border-radius: 3px;
    background: var(--meter-bg, #2a2a2e);
    overflow: hidden;
  }
  .fill {
    height: 100%;
    width: 100%;
    transform-origin: left;
    transition: transform 60ms linear;
    border-radius: 3px;
  }
  .inactive {
    opacity: 0.35;
  }
</style>
