<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { micProcessingConstraints } from '@/core/audio/micProcessing';
  import { isFormatSupported, pickAudioMimeType, pickMimeType } from '@/core/recording/codec';
  import { hasAnySource, isAudioOnly, isSilentVideo, needsTabStream } from '@/core/session/captureMode';
  import type {
    MeetingMeta,
    MicProcessingMode,
    OrphanFile,
    RecordingFormat,
    SessionSnapshot,
  } from '@/core/session/types';
  import { handleMessages, send } from '@/messaging/bus';
  import DriveFolderBrowser from './components/DriveFolderBrowser.svelte';
  import InfoTip from './components/InfoTip.svelte';
  import { wantsMicPreview, type PopupView } from './micPreview';
  import { createLevelProbe, readLevel } from '@/core/audio/levelMeter';
  import { micDeviceState, type MicAccess } from '@/core/audio/micDevices';
  import {
    LEVELS_PORT,
    type ConnectionStatus,
    type LevelsMessage,
    type QueueStatus,
  } from '@/messaging/protocol';
  import { isAutoStopCode, type ErrCode } from '@/shared/errors';
  import { SILENCE_GRACE_MIN, SILENCE_TIMEOUT_MIN } from '@/shared/silence';
  import {
    LOCALE_OPTIONS,
    errorMessage as errorMessageBase,
    setLocale,
    t as tBase,
    type DictKey,
  } from '@/shared/i18n';
  import { createLogger } from '@/shared/logger';
  import { REMINDER_KEY, reminderApplies } from '@/shared/meetingReminder';
  import { MAX_RECENT, listRecent, type RecentRecording } from '@/shared/recent';
  import { ensureHostPermission, normalizeBaseUrl, type LinkedFolder } from '@/core/storage/aiDesktop';
  import {
    AUDIO_ONLY_BITRATE,
    DEFAULT_SETTINGS,
    QUALITY_IDS,
    QUALITY_PRESETS,
    loadSettings,
    qualityOf,
    saveSettings,
    settingsReadOk,
    type AppSettings,
    type QualityId,
    type ThemeId,
  } from '@/shared/settings';

  const log = createLogger('popup');

  /** 麥克風測試的取樣頻率（~20Hz）：音量條看起來連續，CPU 幾乎為零 */
  const MIC_PREVIEW_INTERVAL_MS = 50;

  /** 語言切換重渲染：t/errorMessage 讀取 localeRev，切換時 +1 觸發整頁更新 */
  let localeRev = $state(0);
  const t = (key: DictKey, ...args: (string | number)[]): string => {
    void localeRev;
    return tBase(key, ...args);
  };
  const errorMessage = (code: ErrCode): string => {
    void localeRev;
    // 靜音逾時的分鐘數一律帶上：沒有 {0} 佔位符的訊息會忽略它，
    // 所以不需要為單一錯誤碼在這裡分支，數字也永遠跟常數一致。
    return errorMessageBase(code, SILENCE_TIMEOUT_MIN);
  };

  /** 下拉選單的一個選項（自繪選單，非原生 <select>：要顯示「已連線／未連線」副標） */
  interface DdOption {
    value: string;
    label: string;
    /** 顯示在名稱後的灰字（例如「（未連線）」） */
    hint?: string;
    disabled?: boolean;
  }

  // ---------- state ----------
  let snapshot = $state<SessionSnapshot | null>(null);
  let settings = $state<AppSettings>(structuredClone(DEFAULT_SETTINGS));
  let levels = $state<LevelsMessage>({ tab: 0, mic: 0 });
  /** idle 時麥克風本地預覽音量（與 port 來的 levels 分開，避免互相覆蓋） */
  let micPreviewLevel = $state(0);
  /**
   * 使用者是否按下了「測試麥克風」。
   * 刻意不持久化，也不跨 popup 記憶：待機時自動開麥克風會讓 macOS 的
   * Continuity Microphone（iPhone）跳出收音提示——使用者只是打開 popup，並沒有要錄音。
   * 詳見 docs/design/mic-standby-preview.md
   */
  let micPreviewOn = $state(false);
  /** 測試開不起來時顯示在麥克風那一列的說明（成功或關閉測試就清掉） */
  let micTestError = $state<string | null>(null);
  /** idle 時分頁音量預覽是否啟動中 */
  let tabPreviewActive = $state(false);
  let tabPreviewStarting = false;
  let micDevices = $state<MediaDeviceInfo[]>([]);
  /**
   * 麥克風的可用狀態。三態而不是一個布林：沒有授權與「機器上根本沒有麥克風」
   * 讀到的裝置清單長得一樣，混在一起會讓沒有麥克風的人看到按了也沒用的授權按鈕。
   * 列舉完成前一律當成未授權（最保守：不會誤開麥克風，也不會誤稱找不到裝置）。
   */
  let micAccess = $state<MicAccess>('blocked');
  const micGranted = $derived(micAccess === 'granted');
  let orphans = $state<OrphanFile[]>([]);
  let activeTab = $state<{ id: number; title: string; url: string } | null>(null);
  let busy = $state(false);
  let uiError = $state<string | null>(null);
  let patternsText = $state('');
  let metaMeetingId = $state('');
  /** 檔名（無 UI，沿用分頁標題；保留欄位以免存檔命名行為改變） */
  let fileBase = $state('');
  let driveStatus = $state<{
    configured: boolean;
    connected: boolean;
    email: string | null;
    hasCustomId: boolean;
    customTail: string | null;
    hasCustomSecret: boolean;
    hasRefreshToken: boolean;
  } | null>(null);
  /** 使用者輸入的 client ID（password 欄位；存檔即清空、永不回顯） */
  let clientIdInput = $state('');
  /** 選填 client secret（同 ID：存檔即清空、永不回顯）；有 secret → refresh token 長效授權 */
  let clientSecretInput = $state('');
  let noAudioConfirmed = $state(false);
  /** 主畫面 / 設定頁 / 會議提醒（偵測到會議時由 background 自動打開，見 takePendingReminder） */
  let view = $state<PopupView>('main');
  /** C-4 連線狀態快取（status/get 一次讀取＋status/update 訂閱；popup 不做實際檢查） */
  let connStatus = $state<ConnectionStatus | null>(null);
  /** C-3 補送佇列水位（「⏳ N 部錄影待補上傳」顯示用） */
  let queueInfo = $state<QueueStatus | null>(null);

  // ---- UI 狀態（設計稿 Capyture Popup） ----
  /** 設定頁手風琴：一次只開一個區塊（預設全收合） */
  let openSection = $state<'conn' | 'prompt' | 'rec' | ''>('');
  /** 連線設定分頁（Google Drive / AI Desktop） */
  let connTab = $state<'drive' | 'ai'>('drive');
  /** 目前展開的自繪下拉選單 id（同時只開一個） */
  let openMenu = $state('');
  /** 「最近錄製」展開狀態與清單 */
  let recentOpen = $state(false);
  let recent = $state<RecentRecording[]>([]);
  /** 存檔完成 toast（2.4 秒後自動消失，不留常駐提示） */
  let toast = $state('');
  /** toast 的完整內容（檔名被 ellipsis 截斷時，hover 看得到全名） */
  let toastTitle = $state('');
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  /** 主畫面「重新連線」圖示按鈕的轉圈狀態 */
  let relinking = $state(false);
  /** 本次 popup 生命週期內已驗證過 AI Desktop 網址（連線成功） */
  let aiVerified = $state(false);
  /** 跟隨系統的深淺色偏好（system 主題用；監聽變更即時切換） */
  let systemDark = $state(
    typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)').matches : false,
  );

  /** 實際套用的主題（system → 依 OS 偏好解析為 light/dark） */
  const effectiveTheme = $derived<'light' | 'dark'>(
    settings.ui.theme === 'system' ? (systemDark ? 'dark' : 'light') : settings.ui.theme,
  );

  function toggleSection(key: typeof openSection): void {
    openSection = openSection === key ? '' : key;
    openMenu = '';
  }

  function toggleMenu(id: string): void {
    openMenu = openMenu === id ? '' : id;
  }

  /**
   * 自繪下拉的鍵盤操作。原生 `<select>` 免費提供這些行為，改成自繪選單
   * （為了顯示「已連線／未連線」副標）之後必須自己補回來，否則只用鍵盤
   * 的使用者完全選不到任何設定。事件掛在容器上、用 DOM 查詢取項目，
   * 這樣同一份 snippet 可以重複用在所有下拉而不需要各自持有 ref。
   */
  function onDropdownKey(e: KeyboardEvent, id: string): void {
    const root = e.currentTarget as HTMLElement;
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>('.dd-item:not([disabled])'));
    const focus = (i: number): void => {
      const el = items[Math.max(0, Math.min(items.length - 1, i))];
      el?.focus();
    };
    const index = items.indexOf(document.activeElement as HTMLButtonElement);

    switch (e.key) {
      case 'Escape':
        if (openMenu !== id) return;
        openMenu = '';
        root.querySelector<HTMLButtonElement>('.dd-btn')?.focus();
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        if (openMenu !== id) {
          openMenu = id;
          // 選單此刻才會被建立：等 Svelte flush 完再把焦點放到第一項
          queueMicrotask(() =>
            root.querySelector<HTMLButtonElement>('.dd-item:not([disabled])')?.focus(),
          );
          break;
        }
        focus(index < 0 ? 0 : index + (e.key === 'ArrowDown' ? 1 : -1));
        break;
      }
      case 'Home':
        if (openMenu !== id) return;
        focus(0);
        break;
      case 'End':
        if (openMenu !== id) return;
        focus(items.length - 1);
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  /** 切換連線分頁：兩個分頁共用「新增資料夾」輸入與錯誤列，切過去要是乾淨的 */
  function switchConnTab(tab: 'drive' | 'ai'): void {
    connTab = tab;
    openMenu = '';
    newFolderName = '';
    folderListError = null;
    aiError = null;
  }

  function openSettings(): void {
    view = 'settings';
    openMenu = '';
    // 進設定頁時刷新 Drive OAuth 狀態
    void refreshDriveStatus();
  }

  let port: chrome.runtime.Port | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const sessionState = $derived(snapshot?.state ?? 'idle');
  const isRecordingPhase = $derived(sessionState === 'recording' || sessionState === 'paused');
  const canEditConfig = $derived(sessionState === 'idle' || sessionState === 'error');

  const FORMAT_OPTIONS: { value: RecordingFormat; labelKey: DictKey }[] = [
    { value: 'auto', labelKey: 'fmtAuto' },
    { value: 'mp4-h264', labelKey: 'fmtMp4H264' },
    { value: 'mp4-hevc', labelKey: 'fmtMp4Hevc' },
    { value: 'webm-h264', labelKey: 'fmtWebmH264' },
    { value: 'webm-vp9', labelKey: 'fmtWebmVp9' },
    { value: 'webm-vp8', labelKey: 'fmtWebmVp8' },
    { value: 'webm-av1', labelKey: 'fmtWebmAv1' },
  ];
  let formatSupport = $state<Record<string, boolean>>({});

  /** 畫質檔位 → 顯示字串（解析度／FPS／位元率一併由預設決定） */
  const QUALITY_LABEL: Record<QualityId, DictKey> = {
    low: 'qualityLow',
    medium: 'qualityMedium',
    high: 'qualityHigh',
  };

  // ---------- lifecycle ----------
  onMount(() => {
    handleMessages('popup', {
      'session/update': (snap) => {
        snapshot = snap;
      },
      // C-4：background 推播的連線狀態／佇列變化——狀態燈與待補上傳即時更新
      'status/update': ({ connection, queue }) => {
        connStatus = connection;
        queueInfo = queue;
      },
    });

    // 跟隨系統主題：偏好變更即時反映（addEventListener 舊版容錯用 addListener）
    const mq = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
    const onMq = (e: MediaQueryListEvent): void => {
      systemDark = e.matches;
    };
    try {
      mq?.addEventListener('change', onMq);
    } catch {
      /* 老舊環境無 addEventListener：忽略（開啟 popup 時仍會讀一次） */
    }

    const support: Record<string, boolean> = {};
    for (const opt of FORMAT_OPTIONS) {
      try {
        support[opt.value] = isFormatSupported(opt.value);
      } catch {
        support[opt.value] = false;
      }
    }
    formatSupport = support;

    void (async () => {
      // 會議提醒旗標先開始讀（不擋其他初始化），拿到目前分頁後再比對
      const reminderRead = takePendingReminder();
      try {
        settings = await loadSettings();
        // 讀不到 = 手上是預設值。這時寫入會清掉既有設定，settings.ts 已擋下寫入，
        // 這裡把「改了不會生效」明說出來，免得使用者以為設定存好了。
        if (!settingsReadOk()) uiError = t('settingsReadFailed');
        setLocale(settings.ui.language);
        localeRev++;
        patternsText = settings.meetingPrompt.patterns.join('\n');
        // AI Desktop 網址持久化：填過就預填，不必重新輸入
        aiUrlInput = settings.archive.aiDesktop.baseUrl;
        snapshot = await send('background', 'session/getState', undefined);
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id != null) {
          activeTab = { id: tab.id, title: tab.title ?? '', url: tab.url ?? '' };
          metaMeetingId = extractMeetingId(tab.url);
          fileBase = (tab.title ?? '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 60);
        }
        // 由會議提醒自動打開的 popup：只顯示提醒（這種 popup 不能錄影，Chrome 只認使用者親自點圖示）
        const reminder = await reminderRead;
        if (reminderApplies(reminder.pending, activeTab?.id, reminder.readAt)) view = 'reminder';
        orphans = await send('background', 'orphan/list', undefined);
        await refreshMicDevices();
        // 主畫面「儲存位置」的連線標示需要 Drive 狀態：一律讀一次（毫秒級快取）
        driveStatus = await send('background', 'drive/status', undefined).catch(() => null);
        // C-4/C-3：讀取狀態快取與佇列水位（毫秒級、只讀不檢查），並觸發
        // 一次補上傳——popup 開啟即使用者手勢，interactive 可跳授權
        connStatus = await send('background', 'status/get', undefined).catch(() => null);
        queueInfo = await send('background', 'queue/status', undefined).catch(() => null);
        void send('background', 'queue/drain', { interactive: true }).catch(() => {});
        recent = await listRecent();
      } catch (e) {
        log.warn('init failed', e);
        uiError = toMessage(e);
      } finally {
        // toast 只對「本次開啟後新完成的錄影」響；開 popup 時看到的舊結果不再彈
        lastSavedKey = savedKeyOf(snapshot);
        toastArmed = true;
      }
    })();

    return () => {
      try {
        mq?.removeEventListener('change', onMq);
      } catch {
        /* ignore */
      }
    };
  });

  onDestroy(() => {
    disconnectPort();
    stopMicPreview();
    if (toastTimer) clearTimeout(toastTimer);
  });

  // 錄製中或分頁預覽中連上音量 Port；其餘狀態自動斷線
  $effect(() => {
    if (isRecordingPhase || tabPreviewActive) connectPort();
    else disconnectPort();
  });

  // idle 時的分頁音量預覽：開 popup 即顯示音量（純取樣＋回放，不寫檔）。
  // 設定頁看不到音量 → 進設定頁即釋放擷取，省 CPU；返回主畫面自動重啟
  $effect(() => {
    const want = view === 'main' && canEditConfig && settings.recording.tabAudio.enabled && !!activeTab;
    if (want) void startTabPreview();
    else void stopTabPreview();
  });

  /**
   * 麥克風測試：只有使用者按下測試鈕才開麥克風。
   *
   * 條件一不成立（離開主畫面、取消勾選麥克風、開始錄影）就立刻釋放裝置；條件恢復時
   * 會自動接回去，讓「測試 → 進設定頁換裝置 → 回主畫面繼續測試」不用重按。
   * 「按下測試」這個意圖本身只活在這一次 popup 開啟期間，關掉再開一律從關閉開始。
   */
  $effect(() => {
    const wantPreview = wantsMicPreview({
      requested: micPreviewOn,
      view,
      canEditConfig,
      micEnabled: settings.recording.mic.enabled,
      micGranted,
    });
    const deviceId = settings.recording.mic.deviceId;
    const processing = settings.recording.mic.processing;
    if (wantPreview) void startMicPreview(deviceId, processing);
    else stopMicPreview();
  });

  // ---- 存檔完成 toast（取代常駐灰底提示；2.4 秒後消失） ----
  let toastArmed = false;
  let lastSavedKey = '';

  function savedKeyOf(s: SessionSnapshot | null): string {
    const r = s?.lastResult;
    return r ? `${r.fileName}|${r.sizeBytes}` : '';
  }

  function showToast(msg: string, full = ''): void {
    toast = msg;
    toastTitle = full;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast = '';
      toastTitle = '';
    }, 2400);
  }

  $effect(() => {
    const key = savedKeyOf(snapshot);
    if (!toastArmed || key === lastSavedKey) return;
    lastSavedKey = key;
    if (key) {
      // 檔名可能很長（分頁標題最多 40 字 ＋ 時間戳），畫面上以 ellipsis 截斷，
      // 完整檔名放 title 供 hover 檢視。錄影與純音訊共用同一套文案——
      // 副檔名本身就說明了它是什麼。
      const name = snapshot?.lastResult?.fileName ?? '';
      showToast(t('savedToast', name), name);
      void listRecent().then((r) => (recent = r));
    }
  });

  function connectPort(): void {
    if (port) return;
    try {
      port = chrome.runtime.connect({ name: LEVELS_PORT });
      port.onMessage.addListener((msg: LevelsMessage) => {
        levels = msg;
      });
      port.onDisconnect.addListener(() => {
        port = null;
      });
    } catch (e) {
      log.warn('levels port connect failed', e);
    }
  }

  function disconnectPort(): void {
    try {
      port?.disconnect();
    } catch {
      /* ignore */
    }
    port = null;
    levels = { tab: 0, mic: 0 };
  }

  // ---------- 分頁音量預覽 ----------
  async function startTabPreview(): Promise<void> {
    if (tabPreviewActive || tabPreviewStarting || !activeTab) return;
    tabPreviewStarting = true;
    try {
      // popup 開啟即為使用者手勢：可取得 streamId 做輕量預覽
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: activeTab.id });
      await send('background', 'preview/startTab', { streamId });
      tabPreviewActive = true;
    } catch (e) {
      // 受限頁面 / 無法擷取：靜默略過，僅不顯示預覽
      log.debug('tab preview unavailable', e);
    } finally {
      tabPreviewStarting = false;
    }
  }

  async function stopTabPreview(): Promise<void> {
    if (!tabPreviewActive) return;
    tabPreviewActive = false;
    await send('background', 'preview/stop', undefined).catch(() => {});
  }

  /** 取得擷取 ID；若預覽剛釋放、Chrome 還沒回收舊擷取，等一下重試一次 */
  async function acquireStreamId(tabId: number): Promise<string> {
    try {
      return await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    } catch (first) {
      const msg = first instanceof Error ? first.message : String(first);
      if (!/captur/i.test(msg)) throw first; // 非「已被擷取」類錯誤：直接拋出
      await new Promise((r) => setTimeout(r, 300));
      return await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    }
  }

  // ---------- 麥克風測試（使用者按了才開麥克風，見 micPreview.ts） ----------
  let previewCtx: AudioContext | null = null;
  let previewStream: MediaStream | null = null;
  let previewTimer: ReturnType<typeof setInterval> | null = null;
  let previewGen = 0;

  async function startMicPreview(deviceId: string | null, processing: MicProcessingMode): Promise<void> {
    stopMicPreview();
    micTestError = null; // 新的一次嘗試：清掉上一次的失敗說明
    const gen = ++previewGen;
    try {
      // 與錄製共用同一組 constraints：測試聽到的＝錄進去的
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          ...micProcessingConstraints(processing),
        },
      });
      if (gen !== previewGen) {
        // 使用者在授權／開啟裝置的空檔就關掉測試了：立刻還回麥克風，不要留著
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      previewStream = stream;
      previewCtx = new AudioContext();
      const probe = createLevelProbe(previewCtx);
      previewCtx.createMediaStreamSource(stream).connect(probe.analyser);
      previewTimer = setInterval(() => {
        micPreviewLevel = readLevel(probe) ?? 0;
      }, MIC_PREVIEW_INTERVAL_MS);
      // 裝置被拔掉／被別的程式搶走：track 會 ended，這時測試已經沒有意義，收掉並說明
      stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        if (gen !== previewGen) return; // 已經換一輪了，這是舊 stream 的收尾
        log.warn('mic preview track ended');
        failMicPreview();
      });
    } catch (e) {
      // 授權被撤回／裝置不在了／被其他程式獨佔：把按鈕彈回來並重讀裝置狀態，
      // 不然按鈕會停在「測試中」但什麼都沒發生。
      log.warn('mic preview failed', e);
      failMicPreview();
      void refreshMicDevices();
    }
  }

  /**
   * 測試開不起來或中途斷掉：釋放資源、按鈕彈回、在麥克風那一列說明。
   * 對使用者來說原因（未授權／裝置不見／被佔用）能做的事都一樣，所以只給一句話，
   * 詳細的 DOMException 留在 log 裡。
   */
  function failMicPreview(): void {
    stopMicPreview();
    micPreviewOn = false;
    micTestError = t('micTestFailed');
  }

  function stopMicPreview(): void {
    previewGen++;
    if (previewTimer) clearInterval(previewTimer);
    previewTimer = null;
    if (previewStream) {
      for (const track of previewStream.getTracks()) track.stop();
    }
    previewStream = null;
    if (previewCtx) {
      void previewCtx.close().catch(() => {});
    }
    previewCtx = null;
    micPreviewLevel = 0;
    // 這裡刻意不碰 micTestError：failMicPreview 會先呼叫這支再寫訊息，而它把
    // micPreviewOn 改成 false 又會讓上面的 effect 再停一次——在這裡清掉的話，
    // 使用者只會看到錯誤訊息閃一下就消失。訊息由「下一次嘗試」或使用者關掉測試時清。
  }

  /** 麥克風圖示＝測試開關。關掉時順手收掉失敗說明（沒有在測試就沒有要講的事） */
  function toggleMicTest(): void {
    micTestError = null;
    micPreviewOn = !micPreviewOn;
  }

  // ---------- helpers ----------
  /**
   * 讀出並刪除會議提醒旗標（只用一次：之後使用者自己點圖示打開的 popup 必須是一般模式）。
   * 讀不到（session storage 不可用等）一律當作沒有——最壞情況是顯示一般畫面，不會擋錄影。
   */
  async function takePendingReminder(): Promise<{ pending: unknown; readAt: number }> {
    try {
      const got = await chrome.storage.session.get(REMINDER_KEY);
      const readAt = Date.now();
      if (got[REMINDER_KEY] !== undefined) await chrome.storage.session.remove(REMINDER_KEY).catch(() => {});
      return { pending: got[REMINDER_KEY], readAt };
    } catch {
      return { pending: undefined, readAt: Date.now() };
    }
  }

  function toMessage(e: unknown): string {
    if (e && typeof e === 'object' && 'code' in e) {
      return errorMessage((e as { code: string }).code as ErrCode);
    }
    return e instanceof Error ? e.message : String(e);
  }

  function scheduleSave(): void {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void saveSettings($state.snapshot(settings)), 300);
  }

  function formatDuration(ms: number): string {
    const s = Math.floor(ms / 1000);
    const hh = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    const pad = (n: number) => String(n).padStart(2, '0');
    return hh > 0 ? `${hh}:${pad(mm)}:${pad(ss)}` : `${pad(mm)}:${pad(ss)}`;
  }

  function formatSize(bytes: number): string {
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function extractMeetingId(url: string | undefined): string {
    if (!url) return '';
    const meet = url.match(/meet\.google\.com\/([a-z0-9-]+)/i);
    if (meet?.[1]) return meet[1];
    const zoom = url.match(/zoom\.us\/(?:j|wc)\/(\d+)/i);
    if (zoom?.[1]) return zoom[1];
    const teams = url.match(/teams\.(?:microsoft|live)\.com.*?meetup-join\/([^/?]+)/i);
    if (teams?.[1]) return decodeURIComponent(teams[1]).slice(0, 80);
    return '';
  }

  async function refreshMicDevices(): Promise<void> {
    try {
      const state = micDeviceState(await navigator.mediaDevices.enumerateDevices());
      micDevices = state.devices;
      micAccess = state.access;
    } catch (e) {
      // 列不出裝置（極少見，權限政策或瀏覽器狀態異常）：當成沒有裝置，
      // 至少不會叫使用者去按一個按了也沒用的授權按鈕。
      log.warn('enumerateDevices failed', e);
      micDevices = [];
      micAccess = 'none';
    }
  }

  async function requestMicPermission(): Promise<void> {
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL('/mic-permission.html') });
      window.close();
    } catch (e) {
      uiError = toMessage(e);
    }
  }

  /** 「最近錄製」點擊：雲端錄影開 Drive 連結，本機錄影開下載資料夾 */
  function openRecent(r: RecentRecording): void {
    if (r.link) void chrome.tabs.create({ url: r.link }).catch(() => {});
    else
      try {
        chrome.downloads.showDefaultFolder();
      } catch {
        /* ignore */
      }
  }

  function recentMeta(r: RecentRecording): string {
    const dest =
      r.dest === 'ai' ? t('destSegAi') : r.dest === 'drive' ? t('destSegDrive') : t('destSegLocal');
    return r.folder ? `${dest} / ${r.folder}` : dest;
  }

  // ---------- 歸檔資料夾清單 ----------
  // Drive：由 DriveFolderBrowser 逐層瀏覽（子資料夾／捷徑／共用雲端硬碟），狀態都在元件內；
  // AI Desktop：只列「由本擴充功能建立」的資料夾（後端範圍隔離，行為不變）。
  let aiLinkedFolders = $state<LinkedFolder[] | null>(null);
  let folderListLoading = $state(false);
  let folderListError = $state<string | null>(null);
  let newFolderName = $state('');
  let creatingFolder = $state(false);

  async function loadAiLinkedFolders(): Promise<void> {
    if (folderListLoading) return;
    const base = settings.archive.aiDesktop.baseUrl;
    if (!base) return;
    folderListLoading = true;
    folderListError = null;
    try {
      const res = await send('background', 'aidesktop/folders', { baseUrl: base }, 120_000);
      aiLinkedFolders = res.folders;
    } catch (e) {
      aiLinkedFolders = [];
      folderListError = aiErrMessage(e);
    } finally {
      folderListLoading = false;
    }
  }

  // 連線設定展開時才載入對應分頁的資料夾清單（快取於 popup 生命週期）
  $effect(() => {
    if (view !== 'settings' || openSection !== 'conn') return;
    if (connTab === 'ai' && aiLinked && aiLinkedFolders === null) void loadAiLinkedFolders();
  });

  /**
   * Drive 歸檔資料夾選定（DriveFolderBrowser 的唯一出口）。只寫這兩個欄位：
   * id 空字串＝改回預設路徑模式；name 存「顯示路徑」（如「專案 / 2026」），
   * 主畫面與最近錄製直接顯示它，不需要再查 Drive。
   */
  function pickDriveFolder(sel: { id: string; label: string }): void {
    settings.archive.driveFolderId = sel.id;
    settings.archive.driveFolderName = sel.label;
    scheduleSave();
  }

  function onPickAiFolder(folderId: string): void {
    const f = aiLinkedFolders?.find((x) => x.folder_id === folderId);
    if (f) selectAiFolder(f);
  }

  /** AI Desktop「建立」：後端建立 Drive 資料夾＋KB（Drive 分頁的建立在 DriveFolderBrowser 內） */
  async function createFolder(): Promise<void> {
    const name = newFolderName.trim();
    if (!name || creatingFolder) return;
    creatingFolder = true;
    folderListError = null;
    try {
      const folder = await send(
        'background',
        'aidesktop/createFolder',
        { baseUrl: settings.archive.aiDesktop.baseUrl, name },
        120_000,
      );
      aiLinkedFolders = [...(aiLinkedFolders ?? []), folder];
      selectAiFolder(folder);
      newFolderName = '';
    } catch (e) {
      folderListError = aiErrMessage(e);
    } finally {
      creatingFolder = false;
    }
  }

  // ---------- Drive OAuth ----------
  async function refreshDriveStatus(): Promise<void> {
    driveStatus = await send('background', 'drive/status', undefined).catch(() => null);
  }

  // ---- AI Desktop 串接（一次設定，之後全自動） ----
  /** AI Desktop 錯誤顯示：UNKNOWN code 時保留原始訊息（toMessage 會把它
   *  蓋成「發生未知錯誤」，診斷資訊全沒了——這裡的訊息本來就是給人看的）。 */
  function aiErrMessage(e: unknown): string {
    if (e && typeof e === 'object' && 'code' in e && (e as { code: string }).code !== 'UNKNOWN') {
      return toMessage(e);
    }
    const raw = e instanceof Error ? e.message : String(e);
    return raw.replace(/^Error:\s*/, '') || toMessage(e);
  }

  let aiUrlInput = $state('');
  let aiBusy = $state(false);
  let aiError = $state<string | null>(null);

  async function connectAiDesktop(): Promise<void> {
    if (aiBusy) return;
    aiError = null;
    const base = normalizeBaseUrl(aiUrlInput);
    if (!base) {
      aiError = t('aiDesktopBadUrl');
      return;
    }
    aiBusy = true;
    try {
      // host permission 必須在使用者手勢（按「連線」）中請求，之後永久有效
      const perm = await ensureHostPermission(base);
      if (!perm.ok) {
        aiError =
          perm.reason === 'denied' ? t('aiDesktopPermDenied')
          : perm.reason === 'gesture' ? t('aiDesktopPermGesture')
          : perm.reason === 'manifest' ? t('aiDesktopPermManifest')
          : `${t('aiDesktopNeedPermission')}（${perm.detail}）`;
        return;
      }
      const res = await send('background', 'aidesktop/folders', { baseUrl: base }, 120_000);
      settings.archive.aiDesktop.baseUrl = base;
      aiLinkedFolders = res.folders; // 可為空：UI 會引導直接建立新資料夾
      aiVerified = true;
      await saveSettings($state.snapshot(settings));
    } catch (e) {
      aiError = aiErrMessage(e);
    } finally {
      aiBusy = false;
    }
  }

  /** 中斷 AI Desktop：清掉網址與歸檔資料夾；目的地是 AI 時退回本機（不留半殘狀態）。
   *  archiveDest 是 derived——必須在改動 settings **之前**取值，改完再讀已經是新結果。 */
  async function disconnectAiDesktop(): Promise<void> {
    const wasAiDest = archiveDest === 'ai';
    aiUrlInput = '';
    aiError = null;
    aiVerified = false;
    aiLinkedFolders = null;
    settings.archive.aiDesktop = { enabled: false, baseUrl: '', folderId: '', folderName: '', kbName: '' };
    if (wasAiDest) await applyArchiveDest('local');
    else await saveSettings($state.snapshot(settings));
  }

  function selectAiFolder(f: LinkedFolder): void {
    settings.archive.aiDesktop = {
      enabled: settings.archive.aiDesktop.enabled,
      baseUrl: settings.archive.aiDesktop.baseUrl,
      folderId: f.folder_id,
      folderName: f.folder_name,
      kbName: f.kb_name,
    };
    scheduleSave();
  }

  async function connectDrive(): Promise<void> {
    if (busy) return;
    busy = true;
    uiError = null;
    try {
      await send('background', 'drive/connect', undefined, 120_000);
    } catch (e) {
      uiError = toMessage(e);
    } finally {
      await refreshDriveStatus();
      // 重連後 background 會補上傳＋推播；這裡先拉一次快取讓狀態燈立即更新
      connStatus = await send('background', 'status/get', undefined).catch(() => connStatus);
      queueInfo = await send('background', 'queue/status', undefined).catch(() => queueInfo);
      busy = false;
    }
  }

  /** 主畫面「重新連線」圖示：沒設 client secret 時 token 常過期，一鍵重連省得跑設定頁 */
  async function relinkDrive(): Promise<void> {
    if (relinking) return;
    relinking = true;
    try {
      await connectDrive();
    } finally {
      relinking = false;
    }
  }

  async function clearClientId(): Promise<void> {
    busy = true;
    try {
      await send('background', 'drive/setClientId', { clientId: null });
      await refreshDriveStatus();
      // Drive 斷線後雲端目的地不再可用：退回本機，避免錄完才發現傳不上去
      if (archiveDest !== 'local') await applyArchiveDest('local');
    } catch (e) {
      uiError = toMessage(e);
    } finally {
      busy = false;
    }
  }

  async function clearClientSecret(): Promise<void> {
    busy = true;
    try {
      await send('background', 'drive/setClientSecret', { clientSecret: null });
      await refreshDriveStatus();
    } catch (e) {
      uiError = toMessage(e);
    } finally {
      busy = false;
    }
  }

  /** Client ID 列的「連線」：有輸入就先存（加密路徑）再互動授權；沿用內建 client 時直接授權 */
  async function saveClientIdAndConnect(): Promise<void> {
    if (busy) return;
    // 「連結 Google 帳號」本身就代表要啟用 Drive 連線：先落盤這個旗標，
    // background 的連線狀態／補上傳判斷才會把這個帳號算進去。
    if (!settings.archive.driveAuthEnabled) {
      settings.archive.driveAuthEnabled = true;
      await saveSettings($state.snapshot(settings));
    }
    const value = clientIdInput.trim();
    if (value) {
      busy = true;
      try {
        await send('background', 'drive/setClientId', { clientId: value });
        clientIdInput = '';
        await refreshDriveStatus();
      } catch (e) {
        uiError = toMessage(e);
        busy = false;
        return;
      }
      busy = false;
    } else if (!driveStatus?.configured && !driveStatus?.hasCustomId) {
      return; // 沒 client ID 也沒內建設定：按了也沒用
    }
    // 換帳號／換專案：資料夾瀏覽器只在連線後才掛上，重新掛上時快取自然是空的
    await connectDrive();
  }

  /** Client Secret 列的「授權」：存 secret 後必須再互動授權一次才能拿到 refresh token */
  async function saveClientSecretAndAuthorize(): Promise<void> {
    const value = clientSecretInput.trim();
    if (!value || busy) return;
    busy = true;
    try {
      await send('background', 'drive/setClientSecret', { clientSecret: value });
      clientSecretInput = ''; // 與 client ID 相同：存檔即清空，不留明文
      await refreshDriveStatus();
    } catch (e) {
      uiError = toMessage(e);
      busy = false;
      return;
    }
    busy = false;
    await connectDrive();
  }

  // ---------- actions ----------
  // 三個來源開關的判定全部來自 core/session/captureMode，與 background／offscreen
  // 共用同一組規則——條件散在各處，日後加來源必然會漏改其中一個。
  /** 影像有開但兩個音訊都關 = 無聲影片：合法但可能非本意，沿用「按兩次確認」 */
  const noAudioSelected = $derived(isSilentVideo(settings.recording));
  /** 三個全關：錄了也是空檔案，直接擋掉 */
  const noSourceSelected = $derived(!hasAnySource(settings.recording));
  const audioOnly = $derived(isAudioOnly(settings.recording));
  $effect(() => {
    if (!noAudioSelected) noAudioConfirmed = false;
  });

  async function startRecording(): Promise<void> {
    if (busy || !activeTab || noSourceSelected) return;
    // 防呆：兩個音訊來源都關閉 → 第一次點先警告，再點一次才真的開錄
    if (noAudioSelected && !noAudioConfirmed) {
      noAudioConfirmed = true;
      return;
    }
    busy = true;
    uiError = null;
    // 測試用的麥克風在這裡就還回去：錄製會自己重新取得裝置，沒必要讓兩邊同時持有
    // （在 macOS 上那等於讓 iPhone 的收音提示閃兩次）
    micPreviewOn = false;
    try {
      await saveSettings($state.snapshot(settings));
      const rec = $state.snapshot(settings).recording;
      // 純音訊與錄影是兩條獨立的容器候選鏈。offscreen 端會再驗一次型別是否相符，
      // 這裡先挑好只是為了「開錄前就知道副檔名」（background 用它組檔名）。
      const { mimeType } = audioOnly ? pickAudioMimeType() : pickMimeType(rec.format);
      // tags 留空：標籤交由 AI Desktop 在分析時補上（sidecar schema 不變）
      const meta: MeetingMeta | null = settings.archive.enabled
        ? { meetingId: metaMeetingId.trim(), project: '', tags: [] }
        : null;
      // 同一分頁不能同時有兩個擷取：先等預覽完全釋放，再取正式擷取的 streamId。
      // 純麥克風模式不碰 tabCapture，連 streamId 都不用取——受限頁面（chrome://）
      // 因此也錄得起來。
      await stopTabPreview();
      const streamId = needsTabStream(rec) ? await acquireStreamId(activeTab.id) : null;
      await send('background', 'session/start', {
        streamId,
        tabId: activeTab.id,
        tabTitle: activeTab.title,
        config: {
          ...rec,
          mimeType,
          // 錄影時音訊是配角；純音訊時檔案體積就是全部，降到 96k 立體聲
          audioBitsPerSecond: audioOnly ? AUDIO_ONLY_BITRATE : rec.audioBitsPerSecond,
        },
        meta,
        fileBaseName: fileBase.trim() || null,
      });
    } catch (e) {
      log.error('start failed', e);
      const msg = e instanceof Error ? e.message : String(e);
      // 「invoked / chrome://」才是受限頁面；「already captured」等其他擷取錯誤照實顯示
      uiError = /invok|chrome:\/\/|web\s*store/i.test(msg) ? errorMessage('RESTRICTED_PAGE') : toMessage(e);
    } finally {
      busy = false;
    }
  }

  async function act(action: 'session/stop' | 'session/pause' | 'session/resume'): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await send('background', action, undefined, 35_000);
    } catch (e) {
      uiError = toMessage(e);
    } finally {
      busy = false;
    }
  }

  async function dismissError(): Promise<void> {
    uiError = null;
    // Optimistically clear the backend error too so the banner closes instantly
    // (backendError is derived from snapshot.lastError); then re-sync from the SW.
    if (snapshot) snapshot = { ...snapshot, lastError: null };
    try {
      await send('background', 'session/ackError', undefined);
      snapshot = await send('background', 'session/getState', undefined);
      orphans = await send('background', 'orphan/list', undefined);
    } catch {
      /* ignore — banner already cleared optimistically */
    }
  }

  async function exportOrphan(name: string): Promise<void> {
    busy = true;
    try {
      await send('background', 'orphan/export', { name }, 10 * 60_000);
      orphans = await send('background', 'orphan/list', undefined);
    } catch (e) {
      uiError = toMessage(e);
    } finally {
      busy = false;
    }
  }

  async function deleteOrphan(name: string): Promise<void> {
    busy = true;
    try {
      await send('background', 'orphan/delete', { name });
      orphans = await send('background', 'orphan/list', undefined);
    } catch (e) {
      uiError = toMessage(e);
    } finally {
      busy = false;
    }
  }

  function onGainInput(source: 'tab' | 'mic', value: number): void {
    if (source === 'tab') settings.recording.tabAudio.gain = value;
    else settings.recording.mic.gain = value;
    scheduleSave();
    if (isRecordingPhase) {
      void send('offscreen', 'audio/setGain', { source, value }).catch(() => {});
    }
  }

  function onPatternsChange(value: string): void {
    settings.meetingPrompt.patterns = value
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    patternsText = settings.meetingPrompt.patterns.join('\n');
    scheduleSave();
  }

  /** 畫質檔位：一次寫入解析度／FPS／影像位元率（音訊位元率固定，不動） */
  function setQuality(id: QualityId): void {
    Object.assign(settings.recording, QUALITY_PRESETS[id]);
    scheduleSave();
  }

  const quality = $derived(qualityOf(settings.recording));
  const backendError = $derived(snapshot?.lastError ?? null);
  /** 自動停止（分頁關閉／靜音逾時）：檔案已完整存檔，是提示不是錯誤 → 黃色而非紅色 */
  const noticeOnly = $derived(!uiError && !!backendError && isAutoStopCode(backendError.code));

  /**
   * 編碼器錯誤時可以改用的 WebM 格式；已經在用 WebM、或沒有任何 WebM 可用時為 null。
   * 優先 VP9：它跟 H.264 走完全不同的編碼路徑，是這類錯誤最穩的退路。
   */
  const WEBM_RECOVERY_ORDER: RecordingFormat[] = ['webm-vp9', 'webm-vp8', 'webm-h264', 'webm-av1'];
  const webmRecovery = $derived.by<RecordingFormat | null>(() => {
    if (uiError || backendError?.code !== 'RECORDER_ERROR') return null;
    if (settings.recording.format.startsWith('webm')) return null;
    return WEBM_RECOVERY_ORDER.find((f) => formatSupport[f]) ?? null;
  });

  async function switchToWebm(): Promise<void> {
    const format = webmRecovery;
    if (!format) return;
    settings.recording.format = format;
    await saveSettings($state.snapshot(settings));
    await dismissError();
  }
  const degraded = $derived(snapshot?.stats?.degraded ?? []);

  // ---- 音訊來源圖示的「有聲」偵測：沿用既有 levels／預覽管線，超過門檻圖示亮起 ----
  const micLevelNow = $derived(isRecordingPhase ? levels.mic : micPreviewLevel);
  const tabLive = $derived(
    settings.recording.tabAudio.enabled && (isRecordingPhase || tabPreviewActive) && levels.tab > 0.02,
  );
  const micLive = $derived(settings.recording.mic.enabled && micGranted && micLevelNow > 0.02);
  /**
   * 麥克風圖示（＝測試開關）的 hover 說明。
   * 三種狀態各講各的：沒勾選時說要先勾選（不然停用的按鈕配「點一下測試」很奇怪）、
   * 測試中說再點一次會釋放、其餘說清楚「按下去才會開麥克風」。
   */
  const micTestTip = $derived(
    !settings.recording.mic.enabled
      ? t('micTestNeedsMic')
      : micAccess === 'none'
        ? t('micNoDevice')
        : micPreviewOn
          ? t('micTestStop')
          : t('micTestTip'),
  );

  // ---- 目的地 façade：本機／Google Drive／AI Desktop ↔ 機制開關 ----
  // 底層 settings schema 完全不動；「儲存位置」下拉走同一條寫入路徑。
  type ArchiveDest = 'local' | 'drive' | 'ai';

  const archiveDest: ArchiveDest = $derived(
    settings.archive.aiDesktop.enabled ? 'ai' : settings.archive.uploadToDrive ? 'drive' : 'local',
  );

  const driveConnected = $derived(!!driveStatus?.connected);
  /** AI Desktop 可用：Drive 已連線＋網址已驗證（或先前已選過歸檔資料夾） */
  const aiLinked = $derived(
    driveConnected &&
      !!settings.archive.aiDesktop.baseUrl &&
      (aiVerified || !!settings.archive.aiDesktop.folderId),
  );
  const destConnected = $derived(
    archiveDest === 'local' ? true : archiveDest === 'drive' ? driveConnected : aiLinked,
  );

  const destName = $derived(
    archiveDest === 'ai' ? t('destSegAi') : archiveDest === 'drive' ? t('destSegDrive') : t('destSegLocal'),
  );
  const localFolder = $derived(settings.archive.subfolder || 'BSOS Record');
  /** 主畫面「儲存位置：」後面的路徑；設定頁的「儲存位置資訊」也用同一組來源 */
  const destPath = $derived(
    archiveDest === 'local' ? t('localPathInfo', localFolder)
    : archiveDest === 'drive' ? t('drivePathInfo', settings.archive.driveFolderName || localFolder)
    : t('aiPathInfo', settings.archive.aiDesktop.folderName || settings.archive.aiDesktop.kbName || localFolder),
  );
  const destTail = $derived(
    archiveDest === 'local' ? ` / ${t('localPathInfo', localFolder)}`
    : archiveDest === 'drive' ? ` / ${settings.archive.driveFolderName || localFolder}`
    : ` / ${settings.archive.aiDesktop.folderName || settings.archive.aiDesktop.kbName || localFolder}`,
  );
  /** 主畫面重新連線圖示：雲端目的地＋（沒 client secret 常需重連｜或連線已過期） */
  const showRelink = $derived(
    archiveDest !== 'local' && (!driveStatus?.hasCustomSecret || connStatus?.drive === 'expired'),
  );

  /** 目的地 → 機制開關：本機＝關上傳＋關 AI；Drive／AI＝開上傳＋開 Drive 連線（AI 再開 aiDesktop）。
   *  本機不動 driveAuthEnabled——已連的 Google 帳號保留，改回 Drive 免重連。切換即落盤。 */
  async function applyArchiveDest(dest: ArchiveDest): Promise<void> {
    settings.archive.enabled = dest !== 'local';
    settings.archive.uploadToDrive = dest !== 'local';
    settings.archive.aiDesktop.enabled = dest === 'ai';
    if (dest !== 'local') settings.archive.driveAuthEnabled = true;
    await saveSettings($state.snapshot(settings));
    await refreshDriveStatus();
  }

  // ---- 設定頁下拉選單的選項 ----
  const locOptions = $derived<DdOption[]>([
    { value: 'local', label: t('destSegLocal') },
    {
      value: 'drive',
      label: t('destSegDrive'),
      hint: `（${driveConnected ? t('connectedShort') : t('notConnectedShort')}）`,
      disabled: !driveConnected,
    },
    {
      value: 'ai',
      label: t('destSegAi'),
      hint: `（${aiLinked ? t('connectedShort') : t('notConnectedShort')}）`,
      disabled: !aiLinked,
    },
  ]);
  const locLabel = $derived(
    archiveDest === 'local'
      ? t('destSegLocal')
      : `${destName}（${destConnected ? t('connectedShort') : t('notConnectedShort')}）`,
  );

  const micOptions = $derived<DdOption[]>([
    { value: '', label: t('defaultDevice') },
    ...micDevices.map((d) => ({ value: d.deviceId, label: d.label || t('micNameFallback') })),
  ]);
  const micLabelNow = $derived(
    micOptions.find((o) => o.value === (settings.recording.mic.deviceId ?? ''))?.label ?? t('defaultDevice'),
  );

  const themeOptions = $derived<DdOption[]>([
    { value: 'system', label: t('themeSystem') },
    { value: 'light', label: t('themeLight') },
    { value: 'dark', label: t('themeDark') },
  ]);
  const themeLabelNow = $derived(themeOptions.find((o) => o.value === settings.ui.theme)?.label ?? '');

  const langOptions = $derived<DdOption[]>([
    { value: 'auto', label: t('langAuto') },
    ...LOCALE_OPTIONS.map((lo) => ({ value: lo.id, label: lo.native })),
  ]);
  const langLabelNow = $derived(langOptions.find((o) => o.value === settings.ui.language)?.label ?? '');

  const qualityOptions = $derived<DdOption[]>(
    QUALITY_IDS.map((id) => ({ value: id, label: t(QUALITY_LABEL[id]) })),
  );
  const formatOptions = $derived<DdOption[]>(
    FORMAT_OPTIONS.map((o) => ({
      value: o.value,
      label: `${t(o.labelKey)}${formatSupport[o.value] ? '' : t('fmtUnsupported')}`,
      disabled: !formatSupport[o.value],
    })),
  );
  const formatLabelNow = $derived(
    formatOptions.find((o) => o.value === settings.recording.format)?.label ?? '',
  );

  /** 未選資料夾＝預設路徑模式（BSOS Record/<專案>）：直接寫出會存到哪，而不是「請選擇」 */
  const driveDefaultLabel = $derived(t('driveDefaultFolder', localFolder));
  const driveFolderLabel = $derived(
    settings.archive.driveFolderId ? settings.archive.driveFolderName || settings.archive.driveFolderId : driveDefaultLabel,
  );

  const aiFolderOptions = $derived<DdOption[]>(
    (aiLinkedFolders ?? []).map((f) => ({ value: f.folder_id, label: `${f.folder_name}（${f.kb_name}）` })),
  );
  const aiFolderLabel = $derived(settings.archive.aiDesktop.folderName || t('pickFolderNone'));

  /** 連線設定分頁的狀態膠囊（需求 5：兩個分頁各自顯示連線狀態） */
  const connTargetName = $derived(connTab === 'drive' ? 'Google Drive' : 'AI Desktop');
  const connTargetOk = $derived(connTab === 'drive' ? driveConnected : aiLinked);
</script>

<svelte:window onclick={() => (openMenu = '')} />

<main data-theme={effectiveTheme}>
  <svg width="0" height="0" style="position:absolute" aria-hidden="true">
    <symbol id="cap-info" viewBox="0 0 10.83 10.83"><path fill="currentColor" d="M10.38,3.27c-.55-1.26-1.55-2.26-2.82-2.82C6.2-.15,4.63-.15,3.27.45,2,1,1,2,.45,3.27c-1.19,2.71.07,5.9,2.8,7.11.69.31,1.43.46,2.16.46.66,0,1.32-.12,1.95-.37,1.36-.53,2.43-1.56,3.02-2.9.6-1.37.6-2.93,0-4.3ZM9.62,7.23c-.5,1.14-1.41,2.01-2.56,2.46-1.13.44-2.37.41-3.48-.08C1.27,8.59.21,5.9,1.21,3.6c.47-1.07,1.32-1.92,2.39-2.39.58-.25,1.2-.38,1.81-.38s1.24.13,1.81.38c1.07.47,1.92,1.32,2.39,2.39.5,1.15.5,2.48,0,3.63Z"/><path fill="currentColor" d="M5.4,4.27c-.29,0-.56.23-.56.55v3.45c0,.33.28.56.58.56.3,0,.56-.24.56-.57v-3.44c0-.32-.28-.55-.58-.55Z"/><path fill="currentColor" d="M5.34,2.01c-.44.04-.73.43-.68.85.05.4.42.71.83.66.41-.04.71-.41.67-.83-.04-.4-.39-.72-.83-.68Z"/></symbol>
    <symbol id="cap-chevron" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></symbol>
    <symbol id="cap-check" viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></symbol>
    <symbol id="cap-volume" viewBox="0 0 24 24"><path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/></symbol>
    <symbol id="cap-mic" viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></symbol>
    <symbol id="cap-settings" viewBox="0 0 24 24"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></symbol>
    <symbol id="cap-arrow-left" viewBox="0 0 24 24"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></symbol>
    <symbol id="cap-arrow-up-right" viewBox="0 0 24 24"><path d="M7 17L17 7"/><path d="M8 7h9v9"/></symbol>
    <symbol id="cap-folder" viewBox="0 0 24 24"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></symbol>
    <symbol id="cap-shortcut" viewBox="0 0 24 24"><path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H2"/><path d="m8 16 3-3-3-3"/><path d="M2 16v-1a2 2 0 0 1 2-2h6"/></symbol>
    <symbol id="cap-drive" viewBox="0 0 24 24"><path d="M22 12H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><path d="M6 16h.01"/><path d="M10 16h.01"/></symbol>
    <symbol id="cap-users" viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></symbol>
    <symbol id="cap-undo" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></symbol>
    <symbol id="cap-refresh" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></symbol>
    <symbol id="cap-pause" viewBox="0 0 24 24"><path d="M8.5 4v16"/><path d="M15.5 4v16"/></symbol>
    <symbol id="cap-play" viewBox="0 0 24 24"><path d="M7 4l12 8-12 8V4z"/></symbol>
    <symbol id="cap-save" viewBox="0 0 24 24"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/></symbol>
    <symbol id="cap-relink" viewBox="0 0 9.8 11.22"><path fill="currentColor" d="M1.66,8.45c1.03,1.58,3.04,2.18,4.76,1.45s2.66-2.54,2.28-4.37-1.93-3.08-3.79-3.08h-1.28s.55.56.55.56c.2.2.2.52.01.71s-.52.22-.72.01l-1.44-1.44c-.19-.19-.2-.5-.01-.7L3.48.14c.2-.2.52-.17.7.02.19.2.2.51,0,.71l-.55.56h1.37c2.78.06,4.95,2.43,4.79,5.17-.17,2.96-2.9,5.07-5.79,4.53S-.66,7.67.23,4.83c.08-.25.33-.42.61-.35.26.06.46.34.37.63-.35,1.12-.2,2.34.45,3.34Z"/></symbol>
  </svg>

  <!-- 渲染錯誤保底：單一元件出錯不會讓整個 popup 變成空白，
       使用者仍看得到訊息並可重試（錄影本身跑在 offscreen，不受影響）。 -->
  <svelte:boundary onerror={(e) => log.error('popup render failed', e)}>
    {#snippet failed(_error: unknown, reset: () => void)}
      <div class="crash">
        <span>{errorMessage('UNKNOWN')}</span>
        <button class="btn outline sm" onclick={reset}>{t('mpRetry')}</button>
      </div>
    {/snippet}

  {#if view === 'main'}
    <!-- ═══════════ 主畫面 ═══════════ -->
    <header class="app-header">
      <img
        class="brand-logo"
        src={effectiveTheme === 'dark' ? '/img/bsos_record_dark.svg' : '/img/bsos_record.svg'}
        alt="BSOS RECORD"
      />
      <span class="spacer"></span>
      {#if isRecordingPhase}
        <span class="rec-badge" class:paused={sessionState === 'paused'} title={sessionState === 'paused' ? t('badgePaused') : t('badgeRec')}>
          <svg role="img" aria-label="REC" viewBox="0 0 52.6 22.42"><g><rect fill="none" stroke="currentColor" stroke-width="1.36" x=".68" y=".68" width="51.25" height="21.06" rx="10.53" ry="10.53"></rect><path fill="currentColor" d="M9.65,16.18V6.28c0-.19.09-.28.27-.28h3.26c2.7,0,3.87.7,3.87,2.98,0,1.38-.8,2.38-1.94,2.73-.13.03-.19.06-.19.14,0,.05.02.08.08.17l2.49,3.96c.13.19.14.25.14.33s-.06.14-.19.14h-2.07c-.17,0-.3-.06-.38-.2l-2.27-3.9c-.08-.13-.13-.17-.3-.17h-.33c-.11,0-.16.05-.16.16v3.85c0,.19-.09.27-.28.27h-1.74c-.17,0-.27-.08-.27-.27ZM12.88,10.62c1.08,0,1.79-.5,1.79-1.63s-.55-1.57-1.74-1.57h-.78c-.11,0-.17.06-.17.19v2.84c0,.13.06.17.17.17h.74Z"></path><path fill="currentColor" d="M19.41,16.18V6.28c0-.2.08-.28.27-.28h5.91c.2,0,.28.08.28.27v1.19c0,.19-.08.27-.28.27h-3.64c-.11,0-.17.05-.17.19v2.1c0,.13.06.19.17.19h2.9c.19,0,.27.08.27.25v1.19c0,.19-.08.27-.27.27h-2.9c-.11,0-.17.06-.17.19v2.43c0,.14.06.2.19.2h3.95c.2,0,.25.1.25.28v1.19c0,.17-.05.25-.25.25h-6.24c-.19,0-.27-.08-.27-.27Z"></path><path fill="currentColor" d="M27.49,11.4c0-3.54,1.86-5.62,5.56-5.62.8,0,1.6.16,2.24.39.34.13.41.22.41.5v1.21c0,.24-.05.31-.22.31-.25,0-1.07-.66-2.38-.66-1.93,0-3.17,1.25-3.17,3.78,0,2.26,1.1,3.59,3.17,3.59,1.49,0,2.1-.69,2.41-.69.14,0,.19.09.19.24v1.19c0,.31-.11.45-.56.64-.53.22-1.46.36-2.46.36-3.53,0-5.19-2.07-5.19-5.23Z"></path><circle fill="currentColor" cx="41.93" cy="11.51" r="2.36"></circle></g></svg>
        </span>
      {/if}
      <button class="icon-btn" title={t('settingsTitle')} aria-label={t('settingsTitle')} onclick={openSettings}>
        <svg class="ico" width="16" height="16"><use href="#cap-settings"></use></svg>
      </button>
    </header>

    {#if uiError || backendError}
      <div class="banner dismissible" class:error={!noticeOnly} class:warn={noticeOnly}>
        <span>{uiError ?? errorMessage((backendError?.code ?? 'UNKNOWN') as ErrCode)}</span>
        <button class="link" onclick={dismissError}>{t('gotIt')}</button>
      </div>
      <!-- 編碼器錯誤跟「裝置 × 格式」的組合有關，實務上換成 WebM 就錄得起來。
           把這條唯一有效的自救路徑放在錯誤旁邊，不要讓人自己去設定頁翻。 -->
      {#if webmRecovery}
        <p class="hint recover-row">
          <span>{t('recorderErrorHint')}</span>
          <button class="btn outline sm" onclick={switchToWebm}>{t('switchToWebm')}</button>
        </p>
      {/if}
    {/if}

    {#if orphans.length > 0 && canEditConfig}
      <div class="banner warn">
        <div>{t('orphanBanner', orphans.length)}</div>
        {#each orphans as o (o.name)}
          <div class="orphan-row">
            <span class="orphan-name" title={o.name}>{o.name}（{formatSize(o.sizeBytes)}）</span>
            <button class="mini" disabled={busy} onclick={() => exportOrphan(o.name)}>{t('rescue')}</button>
            <button class="mini danger" disabled={busy} onclick={() => deleteOrphan(o.name)}>✕</button>
          </div>
        {/each}
      </div>
    {/if}

    <!-- 目前所在分頁 -->
    <div class="current-tab">
      <p class="block-label">{t('currentTabLabel')}</p>
      <span class="tab-title" title={activeTab?.title}>{activeTab?.title ?? t('loading')}</span>
    </div>

    {#if isRecordingPhase}
      <!-- 錄製中：計時＋控制 -->
      <div class="rec-block">
        <div class="stats">
          <span class="timer">{formatDuration(snapshot?.stats?.durationMs ?? 0)}</span>
          <span class="stats-right">
            <span class="size">{formatSize(snapshot?.stats?.bytesWritten ?? 0)}</span>
            <!-- 靜音自動停止的功能引導：只在錄製中出現，資訊點就在計時器旁 -->
            <InfoTip text={t('silenceHint', SILENCE_TIMEOUT_MIN, SILENCE_GRACE_MIN)} />
          </span>
        </div>
        {#if degraded.includes('MIC_FAILED')}<div class="chip">{t('chipMicFailed')}</div>{/if}
        {#if degraded.includes('FORMAT_FALLBACK')}<div class="chip">{t('chipFormatFallback')}</div>{/if}
        {#if degraded.includes('TAB_AUDIO_MISSING')}<div class="chip">{t('chipTabAudioMissing')}</div>{/if}
        <div class="controls">
          {#if sessionState === 'recording'}
            <button class="btn outline pill md" disabled={busy} title={t('shortcutsHint')} onclick={() => act('session/pause')}>
              <svg class="ico" width="14" height="14"><use href="#cap-pause"></use></svg>
              {t('pause')}
            </button>
          {:else}
            <button class="btn outline pill md" disabled={busy} title={t('shortcutsHint')} onclick={() => act('session/resume')}>
              <svg class="ico" width="14" height="14"><use href="#cap-play"></use></svg>
              {t('resume')}
            </button>
          {/if}
          <button class="btn primary pill md grow" disabled={busy} title={t('shortcutsHint')} onclick={() => act('session/stop')}>
            <svg class="ico" width="14" height="14"><use href="#cap-save"></use></svg>
            {t('stopSave')}
          </button>
        </div>
      </div>
    {:else if sessionState === 'stopping' || sessionState === 'saving'}
      <div class="saving-block">
        <div class="spinner"></div>
        <div class="dim-text">
          {sessionState === 'stopping'
            ? t('stoppingMsg')
            : snapshot?.uploadProgress != null
              ? t('uploadingMsg', Math.round((snapshot.uploadProgress ?? 0) * 100))
              : t('savingMsg')}
        </div>
        {#if snapshot?.uploadProgress != null}
          <div class="progress">
            <div class="progress-fill" style="width: {Math.round((snapshot.uploadProgress ?? 0) * 100)}%"></div>
          </div>
        {/if}
      </div>
    {:else}
      {#if noSourceSelected}
        <!-- 三個全關：無聲影片還算個檔案，空檔案不是 → 直接擋掉，不給「按兩次」 -->
        <div class="banner warn">{t('noSourceWarn')}</div>
      {:else if noAudioSelected}
        <div class="banner warn">
          {t('noAudioWarn')}{#if noAudioConfirmed}{t('noAudioWarnAgain')}{/if}
        </div>
      {/if}
      <div class="record-wrap">
        <button
          class="btn primary pill record"
          disabled={busy || !activeTab || noSourceSelected}
          title={noSourceSelected ? t('noSourceWarn') : t('hintSwitchTab')}
          onclick={startRecording}
        >
          <span class="rec-dot"></span>
          {noAudioSelected && noAudioConfirmed ? t('confirmNoAudioBtn') : t('startRecord')}
        </button>
      </div>
    {/if}

    <!-- 儲存位置資訊（需求 1）＋重新連線圖示（需求 9） -->
    <div class="save-loc">
      <p class="save-loc-text">
        {t('saveLocationPrefix')}<span class="dest-name">{destName}</span>{destTail}
      </p>
      {#if relinking}
        <span class="relink-spin" aria-hidden="true"></span>
      {:else if showRelink}
        <button
          class="relink-btn"
          title={`${t('reconnectBtn')}｜${t('relinkHint')}`}
          aria-label={t('reconnectBtn')}
          onclick={relinkDrive}
        >
          <svg width="15" height="15" viewBox="0 0 9.8 11.22"><use href="#cap-relink"></use></svg>
        </button>
      {/if}
    </div>
    {#if (queueInfo?.pendingUploads ?? 0) > 0}
      <div class="pending-note">{t('pendingUploads', queueInfo?.pendingUploads ?? 0)}</div>
    {/if}

    <!-- 音訊：開關在上、音量緊接在下（需求 10） -->
    <section class="card vis">
      <div class="card-head">
        <span class="card-title">{t('audioTitle')}</span>
        <InfoTip
          text={`${t('audioTipVideo')}\n${t('audioTipTab')}\n${t('audioTipMic')}\n${t('audioTipMicTest')}`}
        />
      </div>

      <!-- 分頁影像：關閉即進入純音訊模式（輸出 .m4a）。右側唯讀顯示目前畫質／格式，
           關閉時改顯示「純音訊 · M4A」，讓使用者不必進設定頁就知道會錄出什麼。 -->
      <div class="audio-group">
        <div class="audio-row" class:locked={isRecordingPhase}>
          <label class="toggle">
            <input
              type="checkbox"
              bind:checked={settings.recording.video.enabled}
              disabled={!canEditConfig}
              onchange={scheduleSave}
            />
            <span class="box"><svg class="tick" width="11" height="11"><use href="#cap-check"></use></svg></span>
            {t('videoLabel')}
          </label>
          <span class="src-meta" class:off={!settings.recording.video.enabled}>
            {settings.recording.video.enabled
              ? `${t(QUALITY_LABEL[quality])} / ${formatLabelNow}`
              : t('audioOnlyBadge')}
          </span>
        </div>
      </div>

      <div class="audio-group">
        <div class="audio-row" class:locked={isRecordingPhase}>
          <label class="toggle">
            <input
              type="checkbox"
              bind:checked={settings.recording.tabAudio.enabled}
              disabled={!canEditConfig}
              onchange={scheduleSave}
            />
            <span class="box"><svg class="tick" width="11" height="11"><use href="#cap-check"></use></svg></span>
            {t('tabAudioLabel')}
          </label>
          <svg
            class="src-icon"
            class:live={tabLive}
            class:off={!settings.recording.tabAudio.enabled}
            class:rec={isRecordingPhase && settings.recording.tabAudio.enabled}
            width="16"
            height="16"
          ><use href="#cap-volume"></use></svg>
        </div>
        <div class="vol-row" class:muted-block={!settings.recording.tabAudio.enabled}>
          <input
            class="slider"
            type="range"
            min="0"
            max="2"
            step="0.05"
            value={settings.recording.tabAudio.gain}
            disabled={!settings.recording.tabAudio.enabled}
            aria-label={t('tabAudioLabel')}
            oninput={(e) => onGainInput('tab', Number(e.currentTarget.value))}
          />
          <span class="gain-val">{Math.round(settings.recording.tabAudio.gain * 100)}%</span>
        </div>
      </div>

      <div class="audio-group">
        <div class="audio-row" class:locked={isRecordingPhase}>
          <label class="toggle">
            <input
              type="checkbox"
              bind:checked={settings.recording.mic.enabled}
              disabled={!canEditConfig}
              onchange={scheduleSave}
            />
            <span class="box"><svg class="tick" width="11" height="11"><use href="#cap-check"></use></svg></span>
            {t('micLabel')}
          </label>
          <!-- 音量圖示同時是「測試麥克風」的開關：待機時不開麥克風，按了才開（見 micPreview.ts）。
               分頁音訊那一列的同位置是唯讀圖示——分頁聲音不需要借用任何實體裝置。 -->
          <button
            class="src-icon-btn"
            type="button"
            disabled={!canEditConfig || !settings.recording.mic.enabled || !micGranted}
            aria-pressed={micPreviewOn}
            aria-label={micTestTip}
            title={micTestTip}
            onclick={toggleMicTest}
          >
            <svg
              class="src-icon"
              class:testing={micPreviewOn}
              class:live={micLive}
              class:off={!settings.recording.mic.enabled}
              class:rec={isRecordingPhase && settings.recording.mic.enabled}
              width="16"
              height="16"
            ><use href="#cap-mic"></use></svg>
          </button>
        </div>
        <div class="vol-row" class:muted-block={!settings.recording.mic.enabled}>
          <input
            class="slider"
            type="range"
            min="0"
            max="2"
            step="0.05"
            value={settings.recording.mic.gain}
            disabled={!settings.recording.mic.enabled}
            aria-label={t('micLabel')}
            oninput={(e) => onGainInput('mic', Number(e.currentTarget.value))}
          />
          <span class="gain-val">{Math.round(settings.recording.mic.gain * 100)}%</span>
        </div>
        {#if micTestError}
          <p class="hint mic-test-error">{micTestError}</p>
        {/if}
        <!-- 沒有裝置 ≠ 沒有授權：沒有麥克風時給的授權按鈕按了也不會有裝置出現 -->
        {#if settings.recording.mic.enabled && micAccess === 'none'}
          <p class="hint">{t('micNoDevice')}</p>
        {:else if settings.recording.mic.enabled && micAccess === 'blocked'}
          <div class="grant-row">
            <button class="btn outline sm" onclick={requestMicPermission}>{t('grantMic')}</button>
          </div>
        {/if}
      </div>
    </section>

    <!-- 最近錄製 -->
    <div class="recent">
      <button class="recent-toggle" onclick={() => (recentOpen = !recentOpen)} aria-expanded={recentOpen}>
        <span class="card-title">{t('recentTitle')}</span>
        <span class="chev" class:open={recentOpen} aria-hidden="true">
          <svg class="ico thick" width="14" height="14"><use href="#cap-chevron"></use></svg>
        </span>
      </button>
      {#if recentOpen}
        <div class="recent-list">
          {#if recent.length === 0}
            <div class="hint">{t('noRecent')}</div>
          {:else}
            {#each recent as r (r.at + r.fileName)}
              <div class="recent-item">
                <button class="recent-name" title={r.fileName} onclick={() => openRecent(r)}>{r.fileName}</button>
                <span class="recent-meta">{recentMeta(r)}</span>
              </div>
            {/each}
            <p class="hint">{t('recentHint', MAX_RECENT)}</p>
          {/if}
        </div>
      {/if}
    </div>
  {:else if view === 'reminder'}
    <!-- ═══════════ 會議提醒（偵測到會議頁時由 background 自動打開） ═══════════
         只做兩件事：告訴使用者正在會議中、引導點右上角圖示開始錄影（repo owner 2026-09-15 定案，刻意簡潔）。
         不放錄影按鈕：Chrome 只允許使用者親自點工具列圖示後才擷取分頁，openPopup 打開的 popup
         不算（Chrome 152 實測，docs/design/meeting-reminder-popup.md）。點圖示打開的就是一般 popup。 -->
    <header class="app-header">
      <img
        class="brand-logo"
        src={effectiveTheme === 'dark' ? '/img/bsos_record_dark.svg' : '/img/bsos_record.svg'}
        alt="BSOS RECORD"
      />
    </header>
    <p class="reminder-title" role="status">
      {t('reminderTitle')}
      <InfoTip text={t('reminderWhy')} />
    </p>
    <div class="reminder-step">
      <img class="reminder-icon" src="/icon/48.png" alt="" width="28" height="28" />
      <p class="reminder-step-text">{t('reminderStep')}</p>
      <svg class="ico reminder-arrow" width="18" height="18" aria-hidden="true"><use href="#cap-arrow-up-right"></use></svg>
    </div>
  {:else}
    <!-- ═══════════ 設定頁 ═══════════ -->
    <header class="app-header">
      <button class="icon-btn" title={t('backBtn')} aria-label={t('backBtn')} onclick={() => (view = 'main')}>
        <svg class="ico" width="16" height="16"><use href="#cap-arrow-left"></use></svg>
      </button>
      <h1>{t('settingsTitle')}</h1>
      <span class="spacer"></span>
      {#if isRecordingPhase}
        <span class="rec-badge" title={t('badgeRec')}>
          <svg role="img" aria-label="REC" viewBox="0 0 52.6 22.42"><g><rect fill="none" stroke="currentColor" stroke-width="1.36" x=".68" y=".68" width="51.25" height="21.06" rx="10.53" ry="10.53"></rect><path fill="currentColor" d="M9.65,16.18V6.28c0-.19.09-.28.27-.28h3.26c2.7,0,3.87.7,3.87,2.98,0,1.38-.8,2.38-1.94,2.73-.13.03-.19.06-.19.14,0,.05.02.08.08.17l2.49,3.96c.13.19.14.25.14.33s-.06.14-.19.14h-2.07c-.17,0-.3-.06-.38-.2l-2.27-3.9c-.08-.13-.13-.17-.3-.17h-.33c-.11,0-.16.05-.16.16v3.85c0,.19-.09.27-.28.27h-1.74c-.17,0-.27-.08-.27-.27ZM12.88,10.62c1.08,0,1.79-.5,1.79-1.63s-.55-1.57-1.74-1.57h-.78c-.11,0-.17.06-.17.19v2.84c0,.13.06.17.17.17h.74Z"></path><path fill="currentColor" d="M19.41,16.18V6.28c0-.2.08-.28.27-.28h5.91c.2,0,.28.08.28.27v1.19c0,.19-.08.27-.28.27h-3.64c-.11,0-.17.05-.17.19v2.1c0,.13.06.19.17.19h2.9c.19,0,.27.08.27.25v1.19c0,.19-.08.27-.27.27h-2.9c-.11,0-.17.06-.17.19v2.43c0,.14.06.2.19.2h3.95c.2,0,.25.1.25.28v1.19c0,.17-.05.25-.25.25h-6.24c-.19,0-.27-.08-.27-.27Z"></path><path fill="currentColor" d="M27.49,11.4c0-3.54,1.86-5.62,5.56-5.62.8,0,1.6.16,2.24.39.34.13.41.22.41.5v1.21c0,.24-.05.31-.22.31-.25,0-1.07-.66-2.38-.66-1.93,0-3.17,1.25-3.17,3.78,0,2.26,1.1,3.59,3.17,3.59,1.49,0,2.1-.69,2.41-.69.14,0,.19.09.19.24v1.19c0,.31-.11.45-.56.64-.53.22-1.46.36-2.46.36-3.53,0-5.19-2.07-5.19-5.23Z"></path><circle fill="currentColor" cx="41.93" cy="11.51" r="2.36"></circle></g></svg>
        </span>
      {/if}
    </header>

    {#if uiError}
      <div class="banner error">
        <span>{uiError}</span>
        <button class="link" onclick={dismissError}>{t('gotIt')}</button>
      </div>
    {/if}

    <!-- 第一層設定（需求 3）：儲存位置／麥克風裝置／主題／語言，統一下拉式選單 -->
    <div class="prefs">
      <div class="field">
        <p class="field-label">
          {t('storageLocationLabel')}
          <InfoTip text={t('storageLocationHint')} />
        </p>
        <!-- 錄影中鎖定：存檔目的地是在 finalize 當下才讀設定的，
             中途改掉會讓這支錄影跑到使用者沒預期的地方 -->
        {@render dropdown(
          'loc',
          locLabel,
          locOptions,
          (v) => void applyArchiveDest(v as ArchiveDest),
          !canEditConfig,
        )}
        <!-- 需求 4：依所選位置顯示對應的儲存路徑資訊；未連線時先擋下 -->
        {#if !destConnected}
          <p class="notice">{t('locNotice', destName)}</p>
        {:else}
          <p class="path-info">{destPath}</p>
        {/if}
      </div>

      <div class="field">
        <p class="field-label">
          {t('micDeviceLabel')}
          <InfoTip text={t('micDeviceHint')} />
        </p>
        {#if micAccess === 'granted'}
          {@render dropdown(
            'device',
            micLabelNow,
            micOptions,
            (v) => {
              settings.recording.mic.deviceId = v || null;
              scheduleSave();
            },
            !canEditConfig,
          )}
        {:else if micAccess === 'none'}
          <p class="hint">{t('micNoDevice')}</p>
        {:else}
          <button class="btn outline sm" onclick={requestMicPermission}>{t('grantMic')}</button>
        {/if}
      </div>

      <div class="field">
        <p class="field-label">
          {t('themeLabel')}
          <InfoTip text={t('themeHint')} />
        </p>
        {@render dropdown(
          'theme',
          themeLabelNow,
          themeOptions,
          (v) => {
            settings.ui.theme = v as ThemeId;
            scheduleSave();
          },
          false,
        )}
      </div>

      <div class="field">
        <p class="field-label">
          {t('languageLabel')}
          <InfoTip text={t('languageHint')} />
        </p>
        {@render dropdown(
          'lang',
          langLabelNow,
          langOptions,
          (v) => {
            settings.ui.language = v;
            setLocale(v);
            localeRev++;
            scheduleSave();
          },
          false,
        )}
      </div>
    </div>

    <!-- 連線設定（Google Drive / AI Desktop 分頁；client 參數兩邊共用） -->
    <section class="card accordion vis">
      <button class="acc-head" onclick={() => toggleSection('conn')}>
        <span class="acc-title">{t('connTitle')}</span>
        <span class="chev" class:open={openSection === 'conn'} aria-hidden="true">
          <svg class="ico thick" width="14" height="14"><use href="#cap-chevron"></use></svg>
        </span>
      </button>
      {#if openSection === 'conn'}
        <div class="acc-body">
          <div class="conn-tabs" role="tablist">
            <button
              class="conn-tab"
              class:active={connTab === 'drive'}
              role="tab"
              aria-selected={connTab === 'drive'}
              onclick={() => switchConnTab('drive')}
            >Google Drive</button>
            <button
              class="conn-tab"
              class:active={connTab === 'ai'}
              role="tab"
              aria-selected={connTab === 'ai'}
              onclick={() => switchConnTab('ai')}
            >AI Desktop</button>
          </div>

          <!-- 需求 5：分頁下方顯示該目標的連線狀態 -->
          <div class="pill-row">
            <span class="conn-pill" class:on={connTargetOk}>
              <span class="pill-dot"></span>
              {connTargetOk ? t('connPillOn', connTargetName) : t('connPillOff', connTargetName)}
            </span>
          </div>

          {#if connTab === 'drive'}
            <div class="field">
              <p class="field-label">
                Client ID
                <InfoTip text={t('customClientIdHint')} />
              </p>
              <div class="cred-row">
                {#if driveStatus?.hasCustomId}
                  <span class="saved-chip">
                    <svg class="ok-tick" width="14" height="14"><use href="#cap-check"></use></svg>
                    <span class="ellip">{t('clientIdSavedShort', driveStatus.customTail ?? '')}</span>
                  </span>
                  <button class="btn ghost sm" disabled={busy} onclick={clearClientId}>{t('disconnectBtn')}</button>
                {:else if driveConnected}
                  <span class="saved-chip">
                    <svg class="ok-tick" width="14" height="14"><use href="#cap-check"></use></svg>
                    <span class="ellip">{driveStatus?.email ?? t('connectedShort')}</span>
                  </span>
                {:else}
                  <input
                    class="text"
                    type="password"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="xxxxxxxx.apps.googleusercontent.com"
                    bind:value={clientIdInput}
                    disabled={busy}
                  />
                  <button
                    class="btn outline sm"
                    disabled={busy || !(clientIdInput.trim() || driveStatus?.configured)}
                    onclick={saveClientIdAndConnect}
                  >{t('connectShort')}</button>
                {/if}
              </div>
            </div>

            <div class="field">
              <p class="field-label">
                Client Secret (Optional)
                <InfoTip text={t('clientSecretHint')} />
              </p>
              <div class="cred-row" class:step-locked={!driveConnected} title={!driveConnected ? t('needClientIdFirst') : ''}>
                {#if driveStatus?.hasCustomSecret}
                  <span class="saved-chip">
                    <svg class="ok-tick" width="14" height="14"><use href="#cap-check"></use></svg>
                    <span class="ellip">
                      {driveStatus.hasRefreshToken ? t('longAuthActive') : t('clientSecretSaved')}
                    </span>
                  </span>
                  <button class="btn ghost sm" disabled={busy} onclick={clearClientSecret}>{t('deauthorizeBtn')}</button>
                {:else}
                  <input
                    class="text"
                    type="password"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="••••••••••••"
                    bind:value={clientSecretInput}
                    disabled={busy || !driveConnected}
                  />
                  <button
                    class="btn outline sm"
                    disabled={busy || !driveConnected || !clientSecretInput.trim()}
                    onclick={saveClientSecretAndAuthorize}
                  >{t('authorizeBtn')}</button>
                {/if}
              </div>
            </div>

            {#if driveConnected}
              <!-- 需求 6：連線後出現歸檔資料夾；此設定＝「儲存位置」下方顯示的路徑。
                   逐層瀏覽子資料夾／捷徑／共用雲端硬碟，建立資料夾也在瀏覽器內（在目前這一層建立） -->
              <div class="field">
                <p class="field-label">
                  {t('archiveFolderLabel')}
                  <InfoTip text={t('driveFolderHint', localFolder)} />
                </p>
                <DriveFolderBrowser
                  rev={localeRev}
                  selectedId={settings.archive.driveFolderId}
                  currentLabel={driveFolderLabel}
                  defaultLabel={driveDefaultLabel}
                  onpick={pickDriveFolder}
                  onauthchange={refreshDriveStatus}
                />
              </div>
            {/if}
          {:else if !driveConnected}
            <!-- 需求 7：Drive 未連線時不能設定 AI Desktop -->
            <p class="notice">{t('aiNeedsDrive')}</p>
          {:else}
            <div class="field">
              <p class="field-label">
                {t('aiUrlLabel')}
                <InfoTip text={t('aiDesktopInfo')} />
              </p>
              <div class="cred-row">
                {#if aiLinked}
                  <span class="saved-chip">
                    <svg class="ok-tick" width="14" height="14"><use href="#cap-check"></use></svg>
                    <span class="ellip">{t('connectedToUrl', settings.archive.aiDesktop.baseUrl)}</span>
                  </span>
                  <button class="btn ghost sm" onclick={disconnectAiDesktop}>{t('disconnectBtn')}</button>
                {:else}
                  <input
                    class="text"
                    type="text"
                    placeholder="http://localhost:3000"
                    bind:value={aiUrlInput}
                    disabled={aiBusy}
                    onkeydown={(e) => e.key === 'Enter' && connectAiDesktop()}
                  />
                  <button class="btn outline sm" disabled={aiBusy || !aiUrlInput.trim()} onclick={connectAiDesktop}>
                    {#if aiBusy}<span class="mini-spin" aria-hidden="true"></span>{t('connectingShort')}{:else}{t('connectShort')}{/if}
                  </button>
                {/if}
              </div>
            </div>

            {#if aiLinked}
              <!-- 需求 8：AI Desktop 連線後出現歸檔資料夾；同樣對應「儲存位置」資訊 -->
              <div class="field">
                <p class="field-label">
                  {t('archiveFolderLabel')}
                  <InfoTip text={t('aiDesktopScopedInfo')} />
                  {#if folderListLoading || creatingFolder}
                    <span class="link-progress"><span class="mini-spin"></span>{t('linkingShort')}</span>
                  {/if}
                </p>
                {@render dropdown('aiarch', aiFolderLabel, aiFolderOptions, onPickAiFolder, false)}
                <div class="cred-row">
                  <input
                    class="text pill-input"
                    placeholder={t('newFolderPh')}
                    bind:value={newFolderName}
                    disabled={creatingFolder}
                    onkeydown={(e) => e.key === 'Enter' && createFolder()}
                  />
                  <button class="btn outline sm" disabled={creatingFolder || !newFolderName.trim()} onclick={createFolder}>
                    {creatingFolder ? t('aiDesktopCreating') : t('createBtn')}
                  </button>
                </div>
              </div>
            {/if}
            {#if aiError || folderListError}
              <p class="notice">{aiError ?? folderListError}</p>
            {/if}
          {/if}
        </div>
      {/if}
    </section>

    <!-- 會議錄影提醒 -->
    <section class="card accordion vis">
      <button class="acc-head" onclick={() => toggleSection('prompt')}>
        <span class="acc-title">{t('promptTitle')}</span>
        <span class="chev" class:open={openSection === 'prompt'} aria-hidden="true">
          <svg class="ico thick" width="14" height="14"><use href="#cap-chevron"></use></svg>
        </span>
      </button>
      {#if openSection === 'prompt'}
        <div class="acc-body">
          <label class="toggle">
            <input type="checkbox" bind:checked={settings.meetingPrompt.enabled} onchange={scheduleSave} />
            <span class="box"><svg class="tick" width="11" height="11"><use href="#cap-check"></use></svg></span>
            {t('promptEnable')}
            <InfoTip text={t('promptHint')} />
          </label>
          <textarea
            class="patterns"
            rows="7"
            spellcheck="false"
            placeholder={t('patternsPh')}
            disabled={!settings.meetingPrompt.enabled}
            value={patternsText}
            onchange={(e) => onPatternsChange(e.currentTarget.value)}
          ></textarea>
        </div>
      {/if}
    </section>

    <!-- 錄製設定 -->
    <section class="card accordion vis">
      <button class="acc-head" onclick={() => toggleSection('rec')}>
        <span class="acc-title">{t('advancedTitle')}</span>
        <span class="chev" class:open={openSection === 'rec'} aria-hidden="true">
          <svg class="ico thick" width="14" height="14"><use href="#cap-chevron"></use></svg>
        </span>
      </button>
      {#if openSection === 'rec'}
        <div class="acc-body">
          <div class="field">
            <p class="field-label">
              {t('qualityLabel')}
              <InfoTip text={t('qualityHint')} />
            </p>
            {@render dropdown(
              'quality',
              t(QUALITY_LABEL[quality]),
              qualityOptions,
              (v) => setQuality(v as QualityId),
              !canEditConfig || audioOnly,
            )}
          </div>
          <div class="field">
            <p class="field-label">
              {t('formatLabel')}
              <InfoTip text={t('formatHint')} />
            </p>
            {@render dropdown(
              'fmt',
              formatLabelNow,
              formatOptions,
              (v) => {
                settings.recording.format = v as RecordingFormat;
                scheduleSave();
              },
              !canEditConfig || audioOnly,
            )}
          </div>
          {#if audioOnly}
            <!-- 純音訊模式下這兩個下拉沒有意義。保留在畫面上而不是隱藏——
                 隱藏會讓卡片在勾選／取消勾選分頁影像時上下跳動。 -->
            <p class="hint">{t('audioOnlyBadge')}｜{t('audioTipVideo')}</p>
          {/if}
          <p class="hint">{t('shortcutsHint')}</p>
        </div>
      {/if}
    </section>
  {/if}
  </svelte:boundary>

  {#if toast}
    <!-- 需求 2：存檔完成改用 toast，2.4 秒後自動消失 -->
    <div class="toast-wrap">
      <div class="toast" title={toastTitle}>
        <svg class="ok-tick" width="15" height="15"><use href="#cap-check"></use></svg>
        <span class="toast-text">{toast}</span>
      </div>
    </div>
  {/if}
</main>

{#snippet dropdown(id: string, label: string, options: DdOption[], pick: (v: string) => void, disabled: boolean)}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="dd" onclick={(e) => e.stopPropagation()} onkeydown={(e) => onDropdownKey(e, id)}>
    <button
      class="dd-btn"
      class:disabled
      {disabled}
      aria-haspopup="listbox"
      aria-expanded={openMenu === id}
      onclick={() => toggleMenu(id)}
    >
      {label}
    </button>
    <span class="dd-chev" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 10l6 5 6-5"></path></svg>
    </span>
    {#if openMenu === id}
      <div class="dd-menu" role="listbox">
        {#each options as o (o.value)}
          <button
            class="dd-item"
            class:off={o.disabled}
            role="option"
            aria-selected={o.label === label}
            disabled={o.disabled}
            onclick={() => { openMenu = ''; if (!o.disabled) pick(o.value); }}
          >
            <span class="dd-item-name">{o.label}</span>{#if o.hint}<span class="dd-item-hint">{o.hint}</span>{/if}
          </button>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

<style>
  :global(body) {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans TC', 'PingFang TC',
      'Microsoft JhengHei', system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
    background: var(--bg, #fff);
  }

  /* ═══════ Design tokens（依設計稿 Capyture Popup 的 DS token） ═══════ */
  main {
    --bg: #ffffff;
    --fg: #27272a;
    --muted: #e4e4e7;
    --muted-hover: #f4f4f5;
    --muted-fg: #71717a;
    --border: #e4e4e7;
    --secondary: #fafafa;
    --secondary-hover: #e4e4e7;
    --placeholder: #d4d4d8;
    --primary: #ff3131;
    --primary-hover: #ca0b0b;
    --primary-subtle: #ffdfdf;
    --primary-fg: #ffffff;
    --menu-hover: #ffdfdf;
    --success: #3fa55c;
    --success-bg: #e7f5ec;
    --success-fg: #1f7a3d;
    --danger: #dc2626;
    --warn: #b26a00;
    --warn-bg: #fdf3e0;
    --err-bg: #fdebea;
    --err-fg: #c62828;
    --disabled: #f4f4f5;
    --disabled-fg: #a1a1aa;
    --disabled-border: #e4e4e7;
    --field-off-bg: #fafafa;
    --field-off-fg: #52525b;
    --gray-400: #a1a1aa;
    --icon-info: #71717a;
    --radius-sm: 6px;
    --radius-md: 12px;
    --radius-lg: 16px;
    --radius-full: 9999px;

    position: relative;
    width: 400px;
    padding: 16px 16px 16px;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 12px;
    color: var(--fg);
    background: var(--bg);
    font-size: 14px;
  }

  main[data-theme='dark'] {
    --bg: #18181b;
    --fg: #fafafa;
    --muted: #3f3f46;
    --muted-hover: #27272a;
    --muted-fg: #a1a1aa;
    --border: #3f3f46;
    --secondary: #27272a;
    --secondary-hover: #3f3f46;
    --placeholder: #52525b;
    --primary: #ff3131;
    --primary-hover: #ff6262;
    --primary-subtle: #4c0303;
    --primary-fg: #ffffff;
    --menu-hover: #4c0303;
    --success: #4ade80;
    --success-bg: #14321f;
    --success-fg: #86efac;
    --danger: #ff7577;
    --warn: #ffcc80;
    --warn-bg: #332a1a;
    --err-bg: #3a1f22;
    --err-fg: #ff8a80;
    --disabled: #27272a;
    --disabled-fg: #52525b;
    --disabled-border: #3f3f46;
    --field-off-bg: #27272a;
    --field-off-fg: #d4d4d8;
    --icon-info: #e4e4e7;
  }

  .ico {
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .ico.thick {
    stroke-width: 2.5;
  }

  /* ═══════ header ═══════ */
  .app-header {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 34px;
  }
  .brand-logo {
    height: 23px;
    width: auto;
    display: block;
  }
  .spacer {
    flex: 1;
  }
  h1 {
    font-size: 16px;
    font-weight: 600;
    margin: 0;
  }
  .rec-badge {
    display: flex;
    align-items: center;
    color: var(--primary);
    animation: cap-blink 1.2s ease-in-out infinite;
  }
  .rec-badge.paused {
    animation: none;
    opacity: 0.5;
  }
  .rec-badge svg {
    height: 20px;
    width: auto;
    display: block;
  }
  @keyframes cap-blink {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.25;
    }
  }
  .icon-btn {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border: 1px solid transparent;
    border-radius: var(--radius-full);
    background: none;
    color: var(--fg);
    cursor: pointer;
    padding: 0;
    transition: background 0.15s;
  }
  .icon-btn:hover {
    background: var(--secondary-hover);
  }

  /* ═══════ 目前所在分頁 ═══════ */
  .current-tab {
    margin-top: -2px;
  }
  .block-label {
    margin: 0 0 2px;
    font-size: 12px;
    color: var(--muted-fg);
  }
  .tab-title {
    display: block;
    font-size: 14px;
    color: var(--fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* ═══════ 錄製按鈕 / 錄製中 ═══════ */
  .record-wrap {
    display: flex;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 32px;
    padding: 0 12px;
    border-radius: var(--radius-md);
    border: 1px solid transparent;
    font-size: 12px;
    font-weight: 500;
    font-family: inherit;
    cursor: pointer;
    transition: background 0.15s, color 0.15s, border-color 0.15s;
  }
  .btn.primary {
    background: var(--primary);
    color: var(--primary-fg);
  }
  .btn.primary:hover:not(:disabled) {
    background: var(--primary-hover);
  }
  .btn.outline {
    background: var(--bg);
    border-color: var(--border);
    color: var(--fg);
  }
  .btn.outline:hover:not(:disabled) {
    background: var(--secondary-hover);
  }
  .btn.ghost {
    background: var(--secondary);
    border-color: var(--border);
    color: var(--fg);
  }
  .btn.ghost:hover:not(:disabled) {
    background: var(--secondary-hover);
  }
  .btn.pill {
    border-radius: var(--radius-full);
  }
  .btn.sm {
    border-radius: var(--radius-full);
    flex-shrink: 0;
  }
  .btn.md {
    height: 40px;
    padding: 0 16px;
  }
  .btn.grow {
    flex: 1;
  }
  .btn.record {
    width: 100%;
    height: 44px;
    font-size: 14px;
  }
  .btn:disabled {
    background: var(--disabled);
    border-color: var(--disabled-border);
    color: var(--disabled-fg);
    cursor: not-allowed;
  }
  .rec-dot {
    width: 10px;
    height: 10px;
    border-radius: var(--radius-full);
    background: currentColor;
    flex-shrink: 0;
  }
  .rec-block {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .stats {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
  }
  /* 檔案大小與說明資訊點成一組靠右，計時器才不會被擠到中間 */
  .stats-right {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .timer {
    font-size: 30px;
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  .size {
    font-size: 12px;
    color: var(--muted-fg);
    padding-top: 4px;
    font-variant-numeric: tabular-nums;
  }
  .controls {
    display: flex;
    gap: 8px;
  }
  .chip {
    padding: 4px 8px;
    border-radius: var(--radius-sm);
    background: var(--warn-bg);
    color: var(--warn);
    font-size: 11px;
    align-self: flex-start;
  }
  .saving-block {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding: 8px 0;
  }
  .dim-text {
    font-size: 13px;
    color: var(--muted-fg);
  }
  .spinner {
    width: 22px;
    height: 22px;
    border: 3px solid var(--muted);
    border-top-color: var(--primary);
    border-radius: 50%;
    animation: cap-spin 0.9s linear infinite;
  }
  @keyframes cap-spin {
    to {
      transform: rotate(360deg);
    }
  }
  .progress {
    width: 100%;
    height: 6px;
    border-radius: 3px;
    background: var(--muted);
    overflow: hidden;
  }
  .progress-fill {
    height: 100%;
    background: var(--primary);
    border-radius: 3px;
    transition: width 0.3s ease;
  }

  /* ═══════ 儲存位置資訊 ═══════ */
  .save-loc {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 13px;
    color: var(--muted-fg);
  }
  .save-loc-text {
    margin: 0;
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dest-name {
    font-weight: 700;
    color: var(--fg);
  }
  .relink-btn {
    flex-shrink: 0;
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    border: none;
    background: none;
    border-radius: var(--radius-full);
    color: var(--muted-fg);
    cursor: pointer;
    padding: 0;
    transition: background 0.15s, color 0.15s;
  }
  .relink-btn:hover {
    background: var(--menu-hover);
    color: var(--primary);
  }
  .relink-spin,
  .mini-spin {
    width: 13px;
    height: 13px;
    flex-shrink: 0;
    border-radius: var(--radius-full);
    border: 2px solid var(--border);
    border-top-color: var(--primary);
    animation: cap-spin 0.7s linear infinite;
    display: inline-block;
  }
  .mini-spin {
    width: 11px;
    height: 11px;
  }
  .link-progress {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-left: auto;
    font-size: 12px;
    color: var(--muted-fg);
  }
  .pending-note {
    margin-top: -8px;
    font-size: 11px;
    color: var(--warn);
  }

  /* ═══════ 卡片 ═══════ */
  .card {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .card.vis {
    overflow: visible;
  }
  .card-head {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 12px 16px 2px;
  }
  .card-title {
    font-size: 14px;
    font-weight: 700;
    color: var(--muted-fg);
  }
  .acc-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 16px;
    height: 52px;
    box-sizing: border-box;
    border: none;
    background: none;
    cursor: pointer;
    text-align: left;
  }
  .acc-title {
    font-size: 14px;
    font-weight: 700;
    color: var(--fg);
  }
  .acc-body {
    border-top: 1px solid var(--border);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .chev {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    width: 24px;
    height: 24px;
    border-radius: var(--radius-full);
    background: var(--primary-subtle);
    color: var(--primary);
    transition: background 0.15s, color 0.15s, transform 0.15s;
  }
  .chev.open {
    background: var(--primary);
    color: var(--primary-fg);
    transform: rotate(180deg);
  }

  /* ═══════ 音訊 ═══════ */
  .audio-group {
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .audio-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .audio-row.locked {
    opacity: 0.5;
    pointer-events: none;
  }
  .vol-row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding-left: 24px;
  }
  .vol-row.muted-block {
    opacity: 0.45;
    pointer-events: none;
  }
  .gain-val {
    font-size: 12px;
    color: var(--muted-fg);
    width: 38px;
    text-align: right;
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .grant-row {
    display: flex;
  }
  /* 錯誤橫幅底下的自救動作：說明與按鈕同一行，窄語系下按鈕自動換到下一行 */
  .recover-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin: -4px 0 0;
    padding: 0 2px;
  }
  .slider {
    -webkit-appearance: none;
    appearance: none;
    flex: 1;
    min-width: 0;
    height: 3px;
    border-radius: var(--radius-full);
    background: var(--muted);
    outline: none;
    cursor: pointer;
    margin: 6px 0;
  }
  .slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 12px;
    height: 12px;
    border-radius: var(--radius-full);
    background: var(--primary);
    cursor: pointer;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.15);
  }
  .slider:disabled::-webkit-slider-thumb {
    background: var(--gray-400);
  }
  .src-icon {
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
    flex-shrink: 0;
    color: var(--muted-fg);
    transition: color 0.2s;
  }
  /* 麥克風測試的觸發鈕。旁邊分頁音訊那顆是唯讀圖示，所以這顆要看得出「可以點」：
     留一圈內距讓 hover 的底色撐得出來，游標與焦點框照一般按鈕。 */
  .src-icon-btn {
    display: flex;
    margin: -4px; /* 內距不佔版面：視覺位置與唯讀圖示對齊 */
    padding: 4px;
    background: none;
    border: none;
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: background 0.15s;
  }
  .src-icon-btn:hover:not(:disabled) {
    background: var(--menu-hover);
  }
  /* 按下狀態要跟單純 hover 分得開：兩者底色同一個色票，所以多一圈內描邊 */
  .src-icon-btn[aria-pressed='true'] {
    background: var(--primary-subtle);
    box-shadow: inset 0 0 0 1px var(--primary);
  }
  .src-icon-btn:disabled {
    cursor: default;
  }
  .src-icon-btn:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 2px;
  }
  /* 測試開著但還沒有聲音：也要看得出「麥克風正在測試中」，不然使用者會以為沒點到 */
  .src-icon.testing {
    color: var(--primary);
  }
  .mic-test-error {
    margin: 2px 0 0;
    padding-left: 2px;
    color: var(--danger);
  }
  .src-icon.live {
    color: var(--success);
  }
  .src-icon.off {
    opacity: 0.35;
  }
  /* 分頁影像列右側的唯讀資訊（畫質／格式，或「純音訊 · M4A」）。
     min-width:0 + ellipsis：格式名稱在窄語系下不會把勾選框擠掉 */
  .src-meta {
    flex-shrink: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11px;
    color: var(--muted-fg);
    transition: opacity 0.2s;
  }
  .src-meta.off {
    opacity: 0.55;
  }
  .src-icon.rec {
    animation: cap-pulse 1.8s steps(1) infinite;
  }
  @keyframes cap-pulse {
    0%,
    40% {
      color: var(--primary);
    }
    50%,
    90% {
      color: var(--gray-400);
    }
    100% {
      color: var(--primary);
    }
  }

  /* ═══════ 最近錄製 ═══════ */
  .recent {
    border-top: 1px solid var(--border);
    padding-top: 4px;
  }
  .recent-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 12px 10px;
    background: none;
    border: none;
    cursor: pointer;
    text-align: left;
  }
  .recent-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 0 8px 8px 12px;
  }
  .recent-item {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .recent-name {
    border: none;
    background: none;
    padding: 0;
    font-family: inherit;
    font-size: 14px;
    color: var(--fg);
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-decoration: underline;
    text-decoration-color: var(--border);
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .recent-name:hover {
    color: var(--primary);
    text-decoration-color: var(--primary);
  }
  .recent-meta {
    font-size: 10px;
    color: var(--muted-fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* ═══════ 表單 ═══════ */
  .prefs {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .field-label {
    margin: 0;
    font-size: 13px;
    font-weight: 500;
    color: var(--muted-fg);
    display: flex;
    align-items: center;
    gap: 4px;
  }
  input.text,
  textarea {
    width: 100%;
    box-sizing: border-box;
    height: 32px;
    padding: 0 12px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    font-size: 12px;
    font-family: inherit;
    color: var(--fg);
    outline: none;
  }
  input.pill-input {
    border-radius: var(--radius-full);
  }
  textarea {
    height: auto;
    padding: 12px;
    resize: vertical;
    line-height: 22px;
    font-size: 14px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  input.text:focus-visible,
  textarea:focus-visible {
    outline: 2px solid #ff6262;
    outline-offset: 2px;
  }
  input.text::placeholder,
  textarea::placeholder {
    color: var(--placeholder);
  }
  input.text:disabled,
  textarea:disabled {
    background: var(--field-off-bg);
    color: var(--field-off-fg);
    cursor: not-allowed;
  }
  .cred-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .cred-row.step-locked {
    opacity: 0.5;
  }
  .cred-row input.text {
    flex: 1;
    min-width: 0;
  }
  .saved-chip {
    flex: 1;
    min-width: 0;
    height: 32px;
    box-sizing: border-box;
    padding: 0 12px;
    display: flex;
    align-items: center;
    gap: 6px;
    background: var(--field-off-bg);
    border: 1px solid var(--disabled-border);
    border-radius: var(--radius-md);
    color: var(--field-off-fg);
    font-size: 12px;
  }
  .ellip {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ok-tick {
    flex-shrink: 0;
    fill: none;
    stroke: var(--success);
    stroke-width: 2.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  /* checkbox 列 */
  .toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    color: var(--fg);
    cursor: pointer;
    user-select: none;
  }
  .toggle input[type='checkbox'] {
    position: absolute;
    opacity: 0;
    width: 0;
    height: 0;
  }
  .box {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--bg);
    display: grid;
    place-items: center;
    transition: background 0.15s, border-color 0.15s;
  }
  .tick {
    fill: none;
    stroke: transparent;
    stroke-width: 3.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .toggle input:checked + .box {
    background: var(--primary);
    border-color: var(--primary);
  }
  .toggle input:checked + .box .tick {
    stroke: var(--primary-fg);
  }
  .toggle input:disabled + .box {
    background: var(--disabled);
    border-color: var(--disabled-border);
  }
  .toggle input:disabled:checked + .box .tick {
    stroke: var(--disabled-fg);
  }
  .toggle input:focus-visible + .box {
    outline: 2px solid #ff6262;
    outline-offset: 2px;
  }

  /* ═══════ 自繪下拉選單 ═══════ */
  .dd {
    position: relative;
    width: 100%;
  }
  .dd-btn {
    width: 100%;
    height: 32px;
    padding: 0 32px 0 12px;
    box-sizing: border-box;
    text-align: left;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-full);
    font-size: 12px;
    font-family: inherit;
    color: var(--fg);
    cursor: pointer;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    display: block;
    line-height: 30px;
  }
  .dd-btn:focus-visible {
    outline: 2px solid #ff6262;
    outline-offset: 2px;
  }
  .dd-btn:disabled {
    background: var(--disabled);
    color: var(--disabled-fg);
    cursor: not-allowed;
  }
  .dd-chev {
    pointer-events: none;
    position: absolute;
    top: 0;
    right: 0;
    height: 32px;
    width: 32px;
    display: grid;
    place-items: center;
    color: var(--muted-fg);
  }
  .dd-menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 30;
    max-height: 200px;
    overflow-y: auto;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    box-shadow: 0 8px 24px rgb(0 0 0 / 0.12), 0 2px 6px rgb(0 0 0 / 0.06);
    padding: 4px 0;
  }
  .dd-item {
    width: 100%;
    display: block;
    text-align: left;
    border: none;
    background: transparent;
    padding: 8px 16px;
    font-size: 12px;
    font-family: inherit;
    color: var(--fg);
    cursor: pointer;
    transition: background 0.12s;
  }
  .dd-item:hover:not(.off) {
    background: var(--menu-hover);
  }
  .dd-item.off {
    color: var(--disabled-fg);
    cursor: not-allowed;
  }
  .dd-item-name {
    font-weight: 600;
  }
  .dd-item-hint {
    color: inherit;
    opacity: 0.75;
  }

  /* ═══════ 連線設定 ═══════ */
  .conn-tabs {
    display: flex;
    gap: 2px;
    padding: 3px;
    background: var(--bg);
    border: 1.5px solid var(--primary);
    border-radius: var(--radius-full);
  }
  .conn-tab {
    flex: 1;
    height: 40px;
    border: none;
    border-radius: var(--radius-full);
    background: transparent;
    color: var(--muted-fg);
    font-size: 14px;
    font-family: inherit;
    cursor: pointer;
    transition: background 0.15s, color 0.15s;
  }
  .conn-tab.active {
    background: var(--primary);
    color: var(--primary-fg);
    font-weight: 500;
  }
  .pill-row {
    display: flex;
    justify-content: center;
  }
  .conn-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 12px;
    border-radius: var(--radius-full);
    background: var(--muted);
    color: var(--muted-fg);
    font-size: 12px;
    font-weight: 500;
  }
  .conn-pill.on {
    background: var(--success-bg);
    color: var(--success-fg);
  }
  .pill-dot {
    width: 7px;
    height: 7px;
    flex-shrink: 0;
    border-radius: var(--radius-full);
    background: var(--gray-400);
  }
  .conn-pill.on .pill-dot {
    background: var(--success);
  }

  /* ═══════ 提示／橫幅 ═══════ */
  .banner {
    border-radius: var(--radius-md);
    padding: 10px 12px;
    font-size: 13px;
    line-height: 1.5;
  }
  .banner.error {
    background: var(--err-bg);
    color: var(--err-fg);
  }
  .banner.warn {
    background: var(--warn-bg);
    color: var(--warn);
  }
  /* 帶「知道了」按鈕的單行橫幅。獨立修飾類而非掛在 .warn／.error 上——
     .banner.warn 也給孤兒檔橫幅用，那個是多列區塊排版，不能被 flex 蓋掉。 */
  .banner.dismissible {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    align-items: center;
  }
  .banner.dismissible .link {
    color: inherit;
    font-weight: 600;
    flex-shrink: 0;
  }
  .orphan-row {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
  }
  .orphan-name {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link {
    border: none;
    background: none;
    color: var(--muted-fg);
    font-size: 12px;
    cursor: pointer;
    padding: 0;
    font-family: inherit;
  }
  .mini {
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    font-size: 11px;
    border-radius: var(--radius-sm);
    padding: 3px 8px;
    cursor: pointer;
    flex-shrink: 0;
  }
  .mini.danger {
    color: var(--err-fg);
    border-color: transparent;
    background: none;
  }
  .hint {
    margin: 0;
    font-size: 12px;
    color: var(--muted-fg);
    line-height: 1.5;
  }
  .notice {
    margin: 0;
    font-size: 12px;
    color: var(--danger);
    line-height: 1.5;
    padding-left: 12px;
  }
  .path-info {
    margin: 0;
    font-size: 12px;
    color: var(--muted-fg);
    padding-left: 12px;
  }

  /* ═══════ 會議提醒（自動打開的 popup） ═══════ */
  .reminder-title {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 18px;
    font-weight: 700;
    line-height: 1.35;
    color: var(--fg);
  }
  /* 引導框放在一般 popup「開始錄製」按鈕的位置與份量，但它是說明不是按鈕（不能錄，見 template 註解） */
  .reminder-step {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 14px 16px;
    border-radius: var(--radius-lg);
    background: var(--primary-subtle);
    color: var(--fg);
  }
  .reminder-icon {
    flex-shrink: 0;
    display: block;
    border-radius: var(--radius-sm);
  }
  .reminder-step-text {
    margin: 0;
    flex: 1;
    min-width: 0;
    font-size: 14px;
    font-weight: 600;
    line-height: 1.5;
  }
  .reminder-arrow {
    flex-shrink: 0;
    align-self: flex-start;
    color: var(--primary);
  }

  /* ═══════ 渲染錯誤保底 ═══════ */
  .crash {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
    padding: 16px;
    border-radius: var(--radius-lg);
    background: var(--err-bg);
    color: var(--err-fg);
    font-size: 13px;
    line-height: 1.5;
  }

  /* ═══════ toast ═══════ */
  .toast-wrap {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 20px;
    display: flex;
    justify-content: center;
    pointer-events: none;
    z-index: 999;
  }
  .toast {
    display: flex;
    align-items: center;
    gap: 8px;
    max-width: 88%;
    padding: 12px 16px;
    border-radius: var(--radius-full);
    background: var(--fg);
    color: var(--bg);
    font-size: 12px;
    font-weight: 500;
    box-shadow: 0 8px 24px rgb(0 0 0 / 0.18), 0 2px 6px rgb(0 0 0 / 0.08);
    animation: cap-toast 0.22s ease-out;
  }
  /* 檔名可能長到超出 popup 寬度：截成單行，完整名稱在 .toast 的 title 上 */
  .toast-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @keyframes cap-toast {
    from {
      opacity: 0;
      transform: translateY(8px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
</style>
