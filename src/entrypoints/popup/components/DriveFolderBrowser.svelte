<script lang="ts">
  /**
   * Google Drive 歸檔資料夾瀏覽器（逐層進入）。設計：docs/design/drive-folder-browser.md
   *
   * - 內嵌展開、不做浮層：清單要能捲動、要有麵包屑與「建立」，塞進下拉選單會被 popup
   *   高度（600px 上限）擠壓。
   * - 最上層三個入口：我的雲端硬碟／共用雲端硬碟／與我共用。
   * - 點資料夾＝進入；在所在層按「選擇」＝選定。
   * - 捷徑在進入時才解析成目標資料夾，選定時存的是目標 id。
   * - 無寫入權限的資料夾照樣可以進入，只是不能選。
   * - 授權 scope 不足（1.7.0 期間連結的帳號）→ 說明原因並提供「重新授權」，不顯示殘缺清單。
   *
   * 對外只有一個出口：onpick({ id, label })。id 為空字串＝改回預設（BSOS Record/<專案> 路徑模式）。
   * 「能不能選／能不能建／路徑怎麼顯示」的規則都在 driveEntries.ts（純函式、selfcheck 有測），
   * 這裡只負責狀態與畫面。
   *
   * 樣式自帶：App.svelte 的 .btn 等是 scoped style，子元件吃不到；共用的是 main 上的 CSS 變數。
   */
  import { send } from '@/messaging/bus';
  import { errorMessage, t as rawT, type DictKey } from '@/shared/i18n';
  import type { ErrCode } from '@/shared/errors';
  import {
    LIST_SHARED_DRIVES,
    LIST_SHARED_WITH_ME,
    cacheKey,
    canCreate,
    canSelect,
    crumbFromEntry,
    crumbFromResolved,
    myDriveRootCrumb,
    pathLabel,
    type Crumb,
    type DriveEntry,
  } from '@/core/storage/drive/driveEntries';

  let {
    rev = 0,
    selectedId,
    currentLabel,
    defaultLabel,
    onpick,
    onauthchange,
  }: {
    /** 語系版本號：切換語言時觸發重渲染（與 App.svelte 的 localeRev 同一套做法） */
    rev?: number;
    /** 目前選定的資料夾 id；空字串＝預設 */
    selectedId: string;
    /** 收合時觸發鈕上顯示的文字（目前的歸檔位置） */
    currentLabel: string;
    /** 「改用預設資料夾」旁的說明，如「BSOS Record（預設）」 */
    defaultLabel: string;
    onpick: (sel: { id: string; label: string }) => void;
    /** 重新授權成功後通知父層刷新連線狀態 */
    onauthchange?: () => void;
  } = $props();

  const t = (k: DictKey, ...a: (string | number)[]): string => {
    void rev;
    return rawT(k, ...a);
  };

  /** 清單請求逾時：大型共用雲端硬碟一頁 100 筆偶爾偏慢，給比預設 10 秒寬的空間 */
  const REQUEST_TIMEOUT_MS = 60_000;
  /** 重新授權要等使用者在 Google 同意畫面操作完 */
  const REAUTH_TIMEOUT_MS = 120_000;
  /** 這兩種錯誤重試沒用，要重新授權（帶按鈕） */
  const REAUTH_CODES: readonly string[] = ['DRIVE_SCOPE_UPGRADE', 'DRIVE_AUTH_FAILED'];

  interface Level {
    entries: DriveEntry[];
    nextPageToken: string | null;
  }
  interface UiError {
    code: string;
    text: string;
  }

  let expanded = $state(false);
  let stack = $state<Crumb[]>([{ kind: 'home' }]);
  const here = $derived(stack[stack.length - 1]!);

  let level = $state<Level | null>(null);
  let loading = $state(false);
  let loadingMore = $state(false);
  let error = $state<UiError | null>(null);
  /** 正在解析的捷徑列（顯示轉圈、避免連點） */
  let resolvingId = $state<string | null>(null);
  /** 解析失敗的捷徑列 → 錯誤訊息（保留該列並說明，不靜默消失） */
  let rowErrors = $state<Record<string, string>>({});
  let newName = $state('');
  let creating = $state(false);
  let reauthing = $state(false);
  let pathEl = $state<HTMLElement | null>(null);

  // ponytail: 無上限快取，popup 關閉（或本元件卸載）即整個釋放；單層一頁 100 筆，
  // 使用者一次開 popup 實際走訪的層數有限。若日後改成常駐頁面再加 LRU。
  const cache = new Map<string, Level>();
  const resolved = new Map<string, DriveEntry>();
  /**
   * 世代計數：每次換層就遞增。飛行中的請求回來時若世代已變，代表使用者已經離開那一層，
   * 結果直接丟掉——否則快速連點會讓慢回來的上一層清單蓋掉目前這層。
   */
  let gen = 0;

  /** bus 丟出的錯誤帶 code；UNKNOWN 時保留原始訊息（翻成「未知錯誤」診斷資訊就全沒了） */
  function toUiError(e: unknown): UiError {
    const code = e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : 'UNKNOWN';
    const raw = e instanceof Error ? e.message : String(e);
    return { code, text: code !== 'UNKNOWN' ? errorMessage(code as ErrCode) : raw || errorMessage('UNKNOWN') };
  }

  function payloadFor(c: Crumb, pageToken: string | null) {
    if (c.kind === 'list') return { parent: c.list, pageToken };
    if (c.kind === 'folder') return { parent: c.id, driveId: c.driveId, pageToken };
    throw new Error('home has no listing');
  }

  async function load(c: Crumb, refresh = false): Promise<void> {
    const my = ++gen;
    error = null;
    loadingMore = false;
    if (c.kind === 'home') {
      level = null;
      loading = false;
      return;
    }
    const key = cacheKey(c);
    const hit = refresh ? undefined : cache.get(key);
    if (hit) {
      level = hit;
      loading = false;
      return;
    }
    level = null;
    loading = true;
    try {
      const page = await send('background', 'drive/listChildren', payloadFor(c, null), REQUEST_TIMEOUT_MS);
      if (my !== gen) return;
      const lv: Level = { entries: page.entries, nextPageToken: page.nextPageToken };
      cache.set(key, lv);
      level = lv;
    } catch (e) {
      if (my === gen) error = toUiError(e);
    } finally {
      if (my === gen) loading = false;
    }
  }

  async function loadMore(): Promise<void> {
    const c = here;
    const lv = level;
    if (!lv?.nextPageToken || loadingMore) return;
    const my = gen;
    loadingMore = true;
    try {
      const page = await send('background', 'drive/listChildren', payloadFor(c, lv.nextPageToken), REQUEST_TIMEOUT_MS);
      if (my !== gen) return;
      const merged: Level = { entries: [...lv.entries, ...page.entries], nextPageToken: page.nextPageToken };
      cache.set(cacheKey(c), merged);
      level = merged;
    } catch (e) {
      if (my === gen) error = toUiError(e);
    } finally {
      if (my === gen) loadingMore = false;
    }
  }

  function go(c: Crumb): void {
    stack = [...stack, c];
    rowErrors = {};
    void load(c);
  }
  function up(): void {
    if (stack.length <= 1) return;
    stack = stack.slice(0, -1);
    rowErrors = {};
    void load(stack[stack.length - 1]!);
  }
  function jump(i: number): void {
    if (i >= stack.length - 1) return;
    stack = stack.slice(0, i + 1);
    rowErrors = {};
    void load(stack[i]!);
  }

  async function openEntry(e: DriveEntry): Promise<void> {
    if (e.kind !== 'shortcut') {
      go(crumbFromEntry(e, here));
      return;
    }
    const target = await resolveShortcut(e);
    if (target) go(crumbFromResolved(target));
  }

  /** 捷徑 → 目標資料夾（本次開啟內快取）。失敗時把原因掛在該列底下，回 null。 */
  async function resolveShortcut(e: DriveEntry): Promise<DriveEntry | null> {
    const targetId = e.targetId;
    if (!targetId || resolvingId) return null;
    const hit = resolved.get(targetId);
    if (hit) return hit;
    resolvingId = e.id;
    const my = gen;
    try {
      const r = await send('background', 'drive/resolveShortcut', { targetId }, REQUEST_TIMEOUT_MS);
      resolved.set(targetId, r);
      return my === gen ? r : null; // 解析途中使用者已離開這一層：不要把人帶去別的地方
    } catch (err) {
      if (my !== gen) return null;
      const ui = toUiError(err);
      // 授權問題不是這一列的問題：放到清單層，才看得到「重新授權」
      if (REAUTH_CODES.includes(ui.code)) error = ui;
      else rowErrors = { ...rowErrors, [e.id]: ui.text };
      return null;
    } finally {
      resolvingId = null;
    }
  }

  function selectHere(): void {
    const c = here;
    if (!canSelect(c)) return;
    onpick({ id: c.id, label: pathLabel(stack, t('driveRootMy')) });
    expanded = false;
  }

  function useDefault(): void {
    onpick({ id: '', label: '' });
    expanded = false;
  }

  async function create(): Promise<void> {
    const c = here;
    const name = newName.trim();
    if (!canCreate(c) || !name || creating) return;
    creating = true;
    error = null;
    try {
      const entry = await send('background', 'drive/createFolder', { name, parentId: c.id }, REQUEST_TIMEOUT_MS);
      // 放進這一層的快取：之後回到這層不必重打網路就看得到它
      const key = cacheKey(c);
      const lv = cache.get(key);
      if (lv && !lv.entries.some((x) => x.id === entry.id)) {
        const merged = { ...lv, entries: [...lv.entries, entry] };
        cache.set(key, merged);
        if (cacheKey(here) === key) level = merged;
      }
      onpick({ id: entry.id, label: pathLabel([...stack, crumbFromEntry(entry, c)], t('driveRootMy')) });
      newName = '';
      expanded = false;
    } catch (e) {
      error = toUiError(e);
    } finally {
      creating = false;
    }
  }

  /** 跳 Google 同意畫面取得完整權限；成功後清掉以舊權限拿到的清單並重新載入這一層 */
  async function reauthorize(): Promise<void> {
    if (reauthing) return;
    reauthing = true;
    try {
      await send('background', 'drive/reauthorize', undefined, REAUTH_TIMEOUT_MS);
      cache.clear();
      resolved.clear();
      rowErrors = {};
      onauthchange?.();
      await load(here, true);
    } catch (e) {
      error = toUiError(e);
    } finally {
      reauthing = false;
    }
  }

  function toggle(): void {
    expanded = !expanded;
    // 重新打開時停在上次的位置（本次 popup 內），快取命中不打網路
    if (expanded) void load(here);
  }

  function onKeydown(e: KeyboardEvent): void {
    if (e.key === 'Escape' && expanded) {
      expanded = false;
      e.stopPropagation();
    }
  }

  function crumbName(c: Crumb): string {
    if (c.kind === 'home') return t('destSegDrive');
    if (c.kind === 'list') return c.list === LIST_SHARED_DRIVES ? t('driveRootShared') : t('driveRootSharedWithMe');
    return c.isMyDriveRoot ? t('driveRootMy') : c.name;
  }

  function isSelected(e: DriveEntry): boolean {
    return !!selectedId && (e.id === selectedId || (e.kind === 'shortcut' && e.targetId === selectedId));
  }

  const selectable = $derived(canSelect(here));
  const creatable = $derived(canCreate(here));
  /**
   * 按鈕文字本身就是引導：在資料夾裡（不論能不能寫）都寫出資料夾名，使用者知道自己在哪；
   * 在首頁或清單層沒有東西可選，直接告訴他下一步是「進入一個資料夾」。
   */
  const selectText = $derived.by(() => {
    void rev;
    return here.kind === 'folder' ? t('driveSelectHere', crumbName(here)) : t('drivePickFolderFirst');
  });
  /** 「選擇」鈕停用時說清楚為什麼（清單層 vs 沒有寫入權限） */
  const selectTitle = $derived.by(() => {
    void rev;
    if (selectable) return '';
    return here.kind === 'folder' ? t('driveNoWriteHint') : t('driveCantSelectList');
  });
  const hereIsSelected = $derived(here.kind === 'folder' && !!selectedId && here.id === selectedId);
  const needsReauth = $derived(!!error && REAUTH_CODES.includes(error.code));

  // 麵包屑變長時捲到最右邊，永遠看得到目前所在的那一格
  $effect(() => {
    void stack.length;
    if (pathEl) pathEl.scrollLeft = pathEl.scrollWidth;
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="fb" role="group" onkeydown={onKeydown}>
  <div class="fb-trigger-wrap">
    <button
      type="button"
      class="fb-trigger"
      aria-expanded={expanded}
      onclick={toggle}
      title={expanded ? t('driveBrowseClose') : currentLabel}
    >
      <span class="fb-trigger-text">{currentLabel}</span>
    </button>
    <span class="fb-chevron" class:open={expanded} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 10l6 5 6-5"></path></svg>
    </span>
  </div>

  {#if expanded}
    <div class="fb-panel">
      <!-- 麵包屑：← 上一層｜路徑（每格可點回去）｜重新整理 -->
      <div class="fb-bar">
        <button type="button" class="fb-icon" onclick={up} disabled={stack.length <= 1} title={t('driveUp')} aria-label={t('driveUp')}>
          <svg class="ic ic-14"><use href="#cap-arrow-left"></use></svg>
        </button>
        <nav class="fb-path" bind:this={pathEl} aria-label={t('archiveFolderLabel')}>
          {#each stack as c, i (i)}
            {#if i > 0}<span class="fb-sep" aria-hidden="true">›</span>{/if}
            <button
              type="button"
              class="fb-crumb"
              class:current={i === stack.length - 1}
              disabled={i === stack.length - 1}
              onclick={() => jump(i)}
              title={crumbName(c)}
            >{crumbName(c)}</button>
          {/each}
        </nav>
        <button
          type="button"
          class="fb-icon"
          onclick={() => load(here, true)}
          disabled={here.kind === 'home' || loading}
          title={t('driveRefresh')}
          aria-label={t('driveRefresh')}
        >
          <svg class="ic ic-14"><use href="#cap-refresh"></use></svg>
        </button>
      </div>

      <div class="fb-list" role="list">
        {#if here.kind === 'home'}
          <button type="button" class="fb-row" onclick={() => go(myDriveRootCrumb(t('driveRootMy')))} title={t('driveOpenHint', t('driveRootMy'))}>
            <svg class="ic ic-15 fb-kind"><use href="#cap-folder"></use></svg>
            <span class="fb-name">{t('driveRootMy')}</span>
            <svg class="ic ic-14 fb-go"><use href="#cap-chevron"></use></svg>
          </button>
          <button type="button" class="fb-row" onclick={() => go({ kind: 'list', list: LIST_SHARED_DRIVES })} title={t('driveOpenHint', t('driveRootShared'))}>
            <svg class="ic ic-15 fb-kind"><use href="#cap-drive"></use></svg>
            <span class="fb-name">{t('driveRootShared')}</span>
            <svg class="ic ic-14 fb-go"><use href="#cap-chevron"></use></svg>
          </button>
          <button type="button" class="fb-row" onclick={() => go({ kind: 'list', list: LIST_SHARED_WITH_ME })} title={t('driveOpenHint', t('driveRootSharedWithMe'))}>
            <svg class="ic ic-15 fb-kind"><use href="#cap-users"></use></svg>
            <span class="fb-name">{t('driveRootSharedWithMe')}</span>
            <svg class="ic ic-14 fb-go"><use href="#cap-chevron"></use></svg>
          </button>
          {#if selectedId}
            <button type="button" class="fb-row fb-default" onclick={useDefault} title={defaultLabel}>
              <svg class="ic ic-15 fb-kind"><use href="#cap-undo"></use></svg>
              <span class="fb-name">{t('driveUseDefault')}</span>
              <span class="fb-badge">{defaultLabel}</span>
            </button>
          {/if}
        {:else if loading}
          <div class="fb-state"><span class="fb-spinner"></span>{t('loading')}</div>
        {:else if error && !level}
          <div class="fb-state fb-error">
            <span>{error.text}</span>
            {#if needsReauth}
              <button type="button" class="fb-link" onclick={reauthorize} disabled={reauthing}>
                {#if reauthing}<span class="fb-spinner"></span>{/if}{t('driveReauthorize')}
              </button>
            {:else}
              <button type="button" class="fb-link" onclick={() => load(here, true)}>{t('mpRetry')}</button>
            {/if}
          </div>
        {:else if level}
          {#each level.entries as e (e.id)}
            <button
              type="button"
              class="fb-row"
              class:selected={isSelected(e)}
              onclick={() => openEntry(e)}
              disabled={resolvingId === e.id}
              title={t('driveOpenHint', e.name)}
            >
              <svg class="ic ic-15 fb-kind"><use href={e.kind === 'drive' ? '#cap-drive' : e.kind === 'shortcut' ? '#cap-shortcut' : '#cap-folder'}></use></svg>
              <span class="fb-name">{e.name}</span>
              {#if e.kind === 'shortcut'}<span class="fb-badge" title={t('driveShortcutHint')}>{t('driveShortcut')}</span>{/if}
              {#if e.canAddChildren === false}<span class="fb-badge warn" title={t('driveNoWriteHint')}>{t('driveNoWrite')}</span>{/if}
              {#if isSelected(e)}<span class="fb-badge on" title={t('driveSelectedMark')}>✓</span>{/if}
              {#if resolvingId === e.id}<span class="fb-spinner"></span>{:else}<svg class="ic ic-14 fb-go"><use href="#cap-chevron"></use></svg>{/if}
            </button>
            {#if rowErrors[e.id]}<div class="fb-row-err">{rowErrors[e.id]}</div>{/if}
          {:else}
            <div class="fb-state">{t('driveEmpty')}</div>
          {/each}
          {#if level.nextPageToken}
            <button type="button" class="fb-more" onclick={loadMore} disabled={loadingMore}>
              {#if loadingMore}<span class="fb-spinner"></span>{/if}{t('driveLoadMore')}
            </button>
          {/if}
        {/if}
      </div>

      <!-- 清單已顯示但另一個動作（建立、載入更多）失敗：錯誤放在清單下方，不把清單蓋掉 -->
      {#if error && level}
        <div class="fb-row-err fb-err-line">
          <span>{error.text}</span>
          {#if needsReauth}
            <button type="button" class="fb-link" onclick={reauthorize} disabled={reauthing}>{t('driveReauthorize')}</button>
          {/if}
        </div>
      {/if}

      <div class="fb-foot">
        <div class="fb-create">
          <input
            class="fb-input"
            placeholder={t('newFolderPh')}
            bind:value={newName}
            disabled={!creatable || creating}
            title={creatable ? t('driveCreateHint') : t('driveCantCreateHere')}
            onkeydown={(e) => {
              if (e.key === 'Enter') void create();
            }}
          />
          <button
            type="button"
            class="fb-btn"
            onclick={create}
            disabled={!creatable || !newName.trim() || creating}
            title={creatable ? t('driveCreateHint') : t('driveCantCreateHere')}
          >
            {#if creating}<span class="fb-spinner"></span>{/if}{t('createBtn')}
          </button>
        </div>
        <!-- 停用的 button 收不到 hover，說明掛在外層 span 上，滑鼠停上去才看得到原因 -->
        <span class="fb-select-wrap" title={selectTitle}>
          <button type="button" class="fb-btn primary" onclick={selectHere} disabled={!selectable}>
            {#if hereIsSelected}<svg class="ic ic-13"><use href="#cap-check"></use></svg>{/if}{selectText}
          </button>
        </span>
      </div>
    </div>
  {/if}
</div>

<style>
  .fb {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  /* 觸發鈕：與設定頁其他下拉（.dd-btn）同一個外觀 */
  .fb-trigger-wrap {
    position: relative;
  }
  .fb-trigger {
    width: 100%;
    height: 32px;
    box-sizing: border-box;
    padding: 0 32px 0 12px;
    text-align: left;
    background: var(--bg);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: var(--radius-full);
    font-size: 12px;
    font-family: inherit;
    cursor: pointer;
  }
  .fb-trigger:focus-visible {
    outline: 2px solid #ff6262;
    outline-offset: 2px;
  }
  .fb-trigger-text {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    line-height: 30px;
  }
  .fb-chevron {
    pointer-events: none;
    position: absolute;
    top: 0;
    right: 0;
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    color: var(--muted-fg);
    transition: transform 0.15s;
  }
  .fb-chevron.open {
    transform: rotate(180deg);
  }

  .fb-panel {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .fb-bar {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 4px;
    border-bottom: 1px solid var(--border);
  }
  .fb-icon {
    flex: none;
    width: 28px;
    height: 28px;
    border-radius: var(--radius-full);
    border: none;
    background: none;
    color: var(--muted-fg);
    display: grid;
    place-items: center;
    cursor: pointer;
    padding: 0;
  }
  .fb-icon:hover:not(:disabled) {
    background: var(--menu-hover);
    color: var(--primary);
  }
  .fb-icon:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .fb-path {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    overflow-x: auto;
    scrollbar-width: none;
    white-space: nowrap;
  }
  .fb-path::-webkit-scrollbar {
    display: none;
  }
  .fb-sep {
    color: var(--muted-fg);
    font-size: 12px;
    padding: 0 1px;
    flex: none;
  }
  .fb-crumb {
    flex: none;
    max-width: 132px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    border: none;
    background: none;
    padding: 3px 5px;
    border-radius: var(--radius-sm);
    font-size: 12px;
    font-family: inherit;
    color: var(--muted-fg);
    cursor: pointer;
  }
  .fb-crumb:hover:not(:disabled) {
    background: var(--menu-hover);
    color: var(--fg);
  }
  .fb-crumb.current {
    color: var(--fg);
    font-weight: 600;
    cursor: default;
  }

  .fb-list {
    max-height: 216px;
    overflow-y: auto;
    scrollbar-width: thin;
    padding: 2px 0;
  }
  .fb-row {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 7px 10px;
    border: none;
    background: none;
    text-align: left;
    cursor: pointer;
    font-size: 12px;
    font-family: inherit;
    color: var(--fg);
  }
  .fb-row:hover:not(:disabled) {
    background: var(--menu-hover);
  }
  .fb-row:disabled {
    cursor: progress;
  }
  .fb-row.selected .fb-name {
    font-weight: 600;
  }
  .fb-kind {
    color: var(--muted-fg);
  }
  .fb-row.selected .fb-kind {
    color: var(--primary);
  }
  .fb-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fb-go {
    color: var(--muted-fg);
    transform: rotate(-90deg);
  }
  .fb-default {
    border-top: 1px dashed var(--border);
    margin-top: 2px;
  }
  .fb-badge {
    flex: none;
    font-size: 10px;
    line-height: 16px;
    padding: 0 6px;
    border-radius: var(--radius-full);
    background: var(--muted);
    color: var(--muted-fg);
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fb-badge.warn {
    background: var(--err-bg);
    color: var(--err-fg);
  }
  .fb-badge.on {
    background: var(--primary-subtle);
    color: var(--primary);
    font-weight: 700;
  }
  .fb-row-err {
    font-size: 11px;
    color: var(--err-fg);
    background: var(--err-bg);
    padding: 4px 10px 4px 33px;
    line-height: 1.4;
  }
  .fb-err-line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-left: 10px;
  }
  .fb-state {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 10px;
    font-size: 12px;
    color: var(--muted-fg);
  }
  .fb-error {
    color: var(--err-fg);
    justify-content: space-between;
    line-height: 1.5;
  }
  .fb-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border: none;
    background: none;
    padding: 0;
    color: var(--fg);
    text-decoration: underline;
    font-size: 12px;
    font-family: inherit;
    cursor: pointer;
    flex: none;
  }
  .fb-link:disabled {
    cursor: progress;
    opacity: 0.6;
  }
  .fb-more {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px;
    border: none;
    border-top: 1px solid var(--border);
    background: none;
    color: var(--primary);
    font-size: 12px;
    font-weight: 500;
    font-family: inherit;
    cursor: pointer;
  }
  .fb-more:hover:not(:disabled) {
    background: var(--menu-hover);
  }

  .fb-foot {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    border-top: 1px solid var(--border);
  }
  .fb-create {
    display: flex;
    gap: 6px;
  }
  .fb-input {
    flex: 1;
    min-width: 0;
    height: 30px;
    box-sizing: border-box;
    padding: 0 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-full);
    background: var(--bg);
    color: var(--fg);
    font-size: 12px;
    font-family: inherit;
    outline: none;
  }
  .fb-input:focus-visible {
    outline: 2px solid #ff6262;
    outline-offset: 2px;
  }
  .fb-input::placeholder {
    color: var(--placeholder);
  }
  .fb-input:disabled {
    background: var(--field-off-bg);
    color: var(--field-off-fg);
    cursor: not-allowed;
  }
  .fb-btn {
    flex: none;
    height: 30px;
    padding: 0 12px;
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    border: 1px solid var(--border);
    border-radius: var(--radius-full);
    background: var(--bg);
    color: var(--fg);
    font-size: 12px;
    font-weight: 500;
    font-family: inherit;
    cursor: pointer;
    white-space: nowrap;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .fb-btn:hover:not(:disabled) {
    background: var(--secondary-hover);
  }
  .fb-btn.primary {
    background: var(--primary);
    border-color: transparent;
    color: var(--primary-fg);
    width: 100%;
  }
  .fb-btn.primary:hover:not(:disabled) {
    background: var(--primary-hover);
  }
  .fb-btn:disabled {
    background: var(--disabled);
    color: var(--disabled-fg);
    border-color: var(--disabled-border);
    cursor: not-allowed;
  }
  .fb-select-wrap {
    display: block;
  }

  .fb-spinner {
    width: 11px;
    height: 11px;
    flex: none;
    box-sizing: border-box;
    border-radius: 50%;
    border: 2px solid var(--border);
    border-top-color: var(--primary);
    animation: fb-spin 0.8s linear infinite;
  }
  @keyframes fb-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .ic {
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
    flex: none;
  }
  .ic-13 {
    width: 13px;
    height: 13px;
    stroke-width: 3;
  }
  .ic-14 {
    width: 14px;
    height: 14px;
  }
  .ic-15 {
    width: 15px;
    height: 15px;
  }
</style>
