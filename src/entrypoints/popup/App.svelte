<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { MIC_PROCESSING_OPTIONS, micProcessingConstraints } from '@/core/audio/micProcessing';
  import { isFormatSupported, pickMimeType } from '@/core/recording/codec';
  import type {
    MeetingMeta,
    MicProcessingMode,
    OrphanFile,
    RecordingFormat,
    SessionSnapshot,
  } from '@/core/session/types';
  import { handleMessages, send } from '@/messaging/bus';
  import {
    LEVELS_PORT,
    type ConnectionStatus,
    type LevelsMessage,
    type QueueStatus,
  } from '@/messaging/protocol';
  import type { ErrCode } from '@/shared/errors';
  import {
    LOCALE_OPTIONS,
    errorMessage as errorMessageBase,
    setLocale,
    t as tBase,
    type DictKey,
  } from '@/shared/i18n';
  import { createLogger } from '@/shared/logger';
  import { ensureHostPermission, normalizeBaseUrl, type LinkedFolder } from '@/core/storage/aiDesktop';
  import {
    DEFAULT_SETTINGS,
    MAX_DRIVE_LINKS,
    loadSettings,
    saveSettings,
    type AppSettings,
  } from '@/shared/settings';
  import VolumeMeter from './components/VolumeMeter.svelte';

  const log = createLogger('popup');

  /** 語言切換重渲染：t/errorMessage 讀取 localeRev，切換時 +1 觸發整頁更新 */
  let localeRev = $state(0);
  const t = (key: DictKey, ...args: (string | number)[]): string => {
    void localeRev;
    return tBase(key, ...args);
  };
  const errorMessage = (code: ErrCode): string => {
    void localeRev;
    return errorMessageBase(code);
  };

  // ---------- state ----------
  let snapshot = $state<SessionSnapshot | null>(null);
  let settings = $state<AppSettings>(structuredClone(DEFAULT_SETTINGS));
  let levels = $state<LevelsMessage>({ tab: 0, mic: 0 });
  /** idle 時麥克風本地預覽音量（與 port 來的 levels 分開，避免互相覆蓋） */
  let micPreviewLevel = $state(0);
  /** idle 時分頁音量預覽是否啟動中 */
  let tabPreviewActive = $state(false);
  let tabPreviewStarting = false;
  let micDevices = $state<MediaDeviceInfo[]>([]);
  let micGranted = $state(false);
  let orphans = $state<OrphanFile[]>([]);
  let activeTab = $state<{ id: number; title: string; url: string } | null>(null);
  let busy = $state(false);
  let uiError = $state<string | null>(null);
  let patternsText = $state('');
  let metaMeetingId = $state('');
  let metaProject = $state('');
  let fileBase = $state('');
  let newLinkName = $state('');
  let newLinkUrl = $state('');
  let linkHint = $state<string | null>(null);
  let driveStatus = $state<{
    configured: boolean;
    connected: boolean;
    email: string | null;
    hasCustomId: boolean;
    customTail: string | null;
  } | null>(null);
  /** 使用者輸入的 client ID（password 欄位；存檔即清空、永不回顯） */
  let clientIdInput = $state('');
  let noAudioConfirmed = $state(false);
  /** 主畫面 / 設定頁 */
  let view = $state<'main' | 'settings'>('main');
  /** C-4 連線狀態快取（status/get 一次讀取＋status/update 訂閱；popup 不做實際檢查） */
  let connStatus = $state<ConnectionStatus | null>(null);
  /** C-3 補送佇列水位（「⏳ N 部錄影待補上傳」顯示用） */
  let queueInfo = $state<QueueStatus | null>(null);
  /** 設定頁「會議歸檔」區塊展開狀態（點目的地摘要時自動展開） */
  let archiveOpen = $state(false);
  // ---- C-2 首次設定精靈（輕量版）：只在未設定歸檔時出現，可整個跳過 ----
  let wizardOpen = $state(false);
  let wizardStep = $state<1 | 2 | 3>(1);
  let wizardDest = $state<'drive' | 'ai' | null>(null);
  /** 精靈內的原地錯誤訊息（沿用 aiError 模式；不佔頂部橫幅） */
  let wizError = $state<string | null>(null);

  /** 主題色票（swatch 預覽用；實際樣式由 data-theme CSS 變數提供） */
  const THEMES = [
    { id: 'dark', nameKey: 'thDark', bg: '#18181c', accent: '#e53935' },
    { id: 'capy', nameKey: 'thCapy', bg: '#f6ecdd', accent: '#e8826b' },
    { id: 'light', nameKey: 'thLight', bg: '#f4f4f6', accent: '#e53935' },
    { id: 'ocean', nameKey: 'thOcean', bg: '#101723', accent: '#4aa3df' },
    { id: 'forest', nameKey: 'thForest', bg: '#121a14', accent: '#6cae7d' },
    { id: 'sakura', nameKey: 'thSakura', bg: '#faf2f4', accent: '#e0507a' },
  ] as const;

  /** 字體大小 → 整體縮放（std 為預設最小） */
  const FONT_ZOOM: Record<string, number> = { std: 1, lg: 1.15, xl: 1.3 };

  /** 工具列圖示跟著主題切換（水豚主題用可愛版） */
  function applyActionIcon(theme: string): void {
    const prefix = theme === 'capy' ? 'capy-' : '';
    void chrome.action
      .setIcon({
        path: {
          16: `/icon/${prefix}16.png`,
          32: `/icon/${prefix}32.png`,
          48: `/icon/${prefix}48.png`,
          128: `/icon/${prefix}128.png`,
        },
      })
      .catch(() => {});
  }

  function openSettings(): void {
    view = 'settings';
    // 進設定頁時刷新 Drive OAuth 狀態（未設定 client_id 時整個區塊隱藏）
    void send('background', 'drive/status', undefined)
      .then((st) => (driveStatus = st))
      .catch(() => (driveStatus = null));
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
      try {
        settings = await loadSettings();
        setLocale(settings.ui.language);
        localeRev++;
        patternsText = settings.meetingPrompt.patterns.join('\n');
        snapshot = await send('background', 'session/getState', undefined);
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id != null) {
          activeTab = { id: tab.id, title: tab.title ?? '', url: tab.url ?? '' };
          metaMeetingId = extractMeetingId(tab.url);
          fileBase = (tab.title ?? '').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 60);
          if (tab.url?.includes('drive.google.com') && tab.title) {
            newLinkName = tab.title.replace(/\s*-\s*Google\s*(Drive|雲端硬碟|云端硬盘|ドライブ)\s*$/i, '').trim();
          }
        }
        orphans = await send('background', 'orphan/list', undefined);
        await refreshMicDevices();
        if (settings.archive.enabled) {
          driveStatus = await send('background', 'drive/status', undefined).catch(() => null);
        }
        // C-4/C-3：讀取狀態快取與佇列水位（毫秒級、只讀不檢查），並觸發
        // 一次補上傳——popup 開啟即使用者手勢，interactive 可跳授權
        connStatus = await send('background', 'status/get', undefined).catch(() => null);
        queueInfo = await send('background', 'queue/status', undefined).catch(() => null);
        void send('background', 'queue/drain', { interactive: true }).catch(() => {});
      } catch (e) {
        log.warn('init failed', e);
        uiError = toMessage(e);
      }
    })();
  });

  onDestroy(() => {
    disconnectPort();
    stopMicPreview();
  });

  // 錄製中或分頁預覽中連上音量 Port；其餘狀態自動斷線
  $effect(() => {
    if (isRecordingPhase || tabPreviewActive) connectPort();
    else disconnectPort();
  });

  // idle 時的分頁音量預覽：開 popup 即顯示綠色音量條（純取樣＋回放，不寫檔）
  $effect(() => {
    const want = canEditConfig && settings.recording.tabAudio.enabled && !!activeTab;
    if (want) void startTabPreview();
    else void stopTabPreview();
  });

  // 待機時的麥克風即時音量預覽：popup 開著才跑，關閉/開錄即釋放（幾乎零成本）
  $effect(() => {
    const wantPreview = canEditConfig && settings.recording.mic.enabled && micGranted;
    const deviceId = settings.recording.mic.deviceId;
    const processing = settings.recording.mic.processing;
    if (wantPreview) void startMicPreview(deviceId, processing);
    else stopMicPreview();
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

  // ---------- 麥克風待機預覽 ----------
  let previewCtx: AudioContext | null = null;
  let previewStream: MediaStream | null = null;
  let previewTimer: ReturnType<typeof setInterval> | null = null;
  let previewGen = 0;

  async function startMicPreview(deviceId: string | null, processing: MicProcessingMode): Promise<void> {
    stopMicPreview();
    const gen = ++previewGen;
    try {
      // 與錄製共用同一組 constraints：預覽看到的＝錄進去的
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          ...micProcessingConstraints(processing),
        },
      });
      if (gen !== previewGen) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      previewStream = stream;
      previewCtx = new AudioContext();
      const source = previewCtx.createMediaStreamSource(stream);
      const analyser = previewCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      previewTimer = setInterval(() => {
        try {
          analyser.getByteTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = ((buf[i] ?? 128) - 128) / 128;
            sum += v * v;
          }
          micPreviewLevel = Math.min(1, Math.sqrt(sum / buf.length) * 2.5);
        } catch {
          /* ctx 關閉中 */
        }
      }, 50);
    } catch (e) {
      log.warn('mic preview failed', e);
    }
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
  }

  // ---------- helpers ----------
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
      const devices = await navigator.mediaDevices.enumerateDevices();
      // 去重：濾掉 OS 的「預設/通訊」別名，再以 groupId 去掉同一實體裝置的重複
      const seen = new Set<string>();
      micDevices = devices.filter((d) => {
        if (d.kind !== 'audioinput') return false;
        if (d.deviceId === 'default' || d.deviceId === 'communications') return false;
        const key = d.groupId || d.label || d.deviceId;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      micGranted = micDevices.some((d) => d.label !== '');
    } catch {
      micDevices = [];
      micGranted = false;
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

  // ---------- Drive 連結管理 ----------
  function classifyDriveUrl(url: string): { level: 'ok' | 'warn' | 'bad'; msgKey: DictKey } {
    if (!/^https?:\/\/\S+$/i.test(url)) return { level: 'bad', msgKey: 'linkInvalid' };
    if (/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?(?:folders|shared-drives)\/|folder\/d\/)[\w-]{10,}/i.test(url)) {
      return { level: 'ok', msgKey: 'linkOkFolder' };
    }
    if (/drive\.google\.com\/file\/|docs\.google\.com\//i.test(url)) return { level: 'warn', msgKey: 'linkFileWarn' };
    if (/drive\.google\.com/i.test(url)) return { level: 'warn', msgKey: 'linkUnsure' };
    return { level: 'warn', msgKey: 'linkNotDrive' };
  }

  const newLinkStatus = $derived(newLinkUrl.trim() ? classifyDriveUrl(newLinkUrl.trim()) : null);

  function defaultLinkName(url: string): string {
    const id = url.match(/(?:folders\/|folder\/d\/)([\w-]{6,})/i)?.[1];
    if (id) return t('defaultLinkFolder', id.slice(0, 6));
    try {
      return new URL(url).hostname;
    } catch {
      return t('defaultLinkN', settings.archive.driveLinks.length + 1);
    }
  }

  function verifyLink(url: string): void {
    void chrome.tabs.create({ url }).catch(() => {});
  }

  function addLink(): void {
    linkHint = null;
    const url = newLinkUrl.trim();
    const status = classifyDriveUrl(url);
    if (status.level === 'bad') {
      linkHint = t(status.msgKey);
      return;
    }
    if (settings.archive.driveLinks.some((l) => l.url === url)) {
      linkHint = t('linkDup');
      return;
    }
    if (settings.archive.driveLinks.length >= MAX_DRIVE_LINKS) {
      linkHint = t('linkMax', MAX_DRIVE_LINKS);
      return;
    }
    const name = newLinkName.trim() || defaultLinkName(url);
    settings.archive.driveLinks.unshift({ name, url, addedAt: Date.now() });
    if (!settings.archive.activeDriveLink) settings.archive.activeDriveLink = url;
    newLinkName = '';
    newLinkUrl = '';
    scheduleSave();
  }

  function removeLink(url: string): void {
    settings.archive.driveLinks = settings.archive.driveLinks.filter((l) => l.url !== url);
    if (settings.archive.activeDriveLink === url) {
      settings.archive.activeDriveLink = settings.archive.driveLinks[0]?.url ?? null;
    }
    scheduleSave();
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
  let aiFolders = $state<LinkedFolder[] | null>(null);

  function onAiDesktopToggle(): void {
    aiError = null;
    aiFolders = null;
    if (settings.archive.aiDesktop.enabled && settings.archive.aiDesktop.baseUrl && !aiUrlInput) {
      aiUrlInput = settings.archive.aiDesktop.baseUrl;
    }
    scheduleSave();
  }

  async function connectAiDesktop(): Promise<void> {
    if (aiBusy) return;
    aiError = null;
    aiFolders = null;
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
      aiFolders = res.folders; // 可為空：UI 會引導直接建立新資料夾
      scheduleSave();
    } catch (e) {
      aiError = aiErrMessage(e);
    } finally {
      aiBusy = false;
    }
  }

  let aiNewFolderName = $state('');
  let aiCreating = $state(false);

  async function createAiFolder(): Promise<void> {
    const name = aiNewFolderName.trim();
    if (!name || aiCreating) return;
    aiError = null;
    aiCreating = true;
    try {
      const folder = await send(
        'background',
        'aidesktop/createFolder',
        { baseUrl: settings.archive.aiDesktop.baseUrl, name },
        120_000,
      );
      aiNewFolderName = '';
      selectAiFolder(folder); // 建立成功直接選用，零多餘步驟
    } catch (e) {
      aiError = aiErrMessage(e);
    } finally {
      aiCreating = false;
    }
  }

  function selectAiFolder(f: LinkedFolder): void {
    settings.archive.aiDesktop = {
      enabled: true,
      baseUrl: settings.archive.aiDesktop.baseUrl,
      folderId: f.folder_id,
      folderName: f.folder_name,
      kbName: f.kb_name,
    };
    aiFolders = null;
    scheduleSave();
  }

  function changeAiFolder(): void {
    aiUrlInput = settings.archive.aiDesktop.baseUrl;
    settings.archive.aiDesktop = { ...settings.archive.aiDesktop, folderId: '', folderName: '', kbName: '' };
    aiFolders = null;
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

  function onDriveUploadToggle(): void {
    scheduleSave();
    if (settings.archive.uploadToDrive && driveStatus?.configured && !driveStatus.connected) {
      void connectDrive();
    }
  }

  /** 總開關切換：立即落盤再刷新狀態（status 讀的是 storage） */
  async function onDriveAuthToggle(): Promise<void> {
    await saveSettings($state.snapshot(settings));
    await refreshDriveStatus();
  }

  async function saveClientId(): Promise<void> {
    const value = clientIdInput.trim();
    if (!value) return;
    busy = true;
    try {
      await send('background', 'drive/setClientId', { clientId: value });
      clientIdInput = ''; // 立即清空輸入框，不留明文
      await refreshDriveStatus();
    } catch (e) {
      uiError = toMessage(e);
    } finally {
      busy = false;
    }
  }

  async function clearClientId(): Promise<void> {
    busy = true;
    try {
      await send('background', 'drive/setClientId', { clientId: null });
      await refreshDriveStatus();
    } catch (e) {
      uiError = toMessage(e);
    } finally {
      busy = false;
    }
  }

  // ---------- actions ----------
  const noAudioSelected = $derived(!settings.recording.tabAudio.enabled && !settings.recording.mic.enabled);
  $effect(() => {
    if (!noAudioSelected) noAudioConfirmed = false;
  });

  async function startRecording(): Promise<void> {
    if (busy || !activeTab) return;
    // 防呆：兩個音訊來源都關閉 → 第一次點先警告，再點一次才真的開錄
    if (noAudioSelected && !noAudioConfirmed) {
      noAudioConfirmed = true;
      return;
    }
    busy = true;
    uiError = null;
    try {
      await saveSettings($state.snapshot(settings));
      const { mimeType } = pickMimeType(settings.recording.format);
      // tags 留空：標籤交由 AI Desktop 在分析時補上（sidecar schema 不變）
      const meta: MeetingMeta | null = settings.archive.enabled
        ? { meetingId: metaMeetingId.trim(), project: metaProject.trim(), tags: [] }
        : null;
      // 同一分頁不能同時有兩個擷取：先等預覽完全釋放，再取正式擷取的 streamId
      await stopTabPreview();
      const streamId = await acquireStreamId(activeTab.id);
      await send('background', 'session/start', {
        streamId,
        tabId: activeTab.id,
        tabTitle: activeTab.title,
        config: { ...$state.snapshot(settings).recording, mimeType },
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

  async function act(action: 'session/stop' | 'session/pause' | 'session/resume' | 'session/cancelCountdown'): Promise<void> {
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

  function setResolution(value: string): void {
    const [w, h] = value.split('x').map(Number);
    if (w && h) {
      settings.recording.width = w;
      settings.recording.height = h;
      scheduleSave();
    }
  }

  const resolutionValue = $derived(`${settings.recording.width}x${settings.recording.height}`);
  const backendError = $derived(snapshot?.lastError ?? null);
  const degraded = $derived(snapshot?.stats?.degraded ?? []);
  const FORMAT_EFFICIENCY: Record<RecordingFormat, number> = {
    auto: 0.7,
    'mp4-h264': 0.7,
    'webm-h264': 0.7,
    'webm-vp8': 0.75,
    'webm-vp9': 0.55,
    'mp4-hevc': 0.55,
    'webm-av1': 0.45,
  };
  const estCapGbPerHour = $derived(
    ((settings.recording.videoBitsPerSecond + settings.recording.audioBitsPerSecond) * 3600) / 8 / 1e9,
  );
  const estTypicalGbPerHour = $derived(
    Math.min(
      estCapGbPerHour,
      estCapGbPerHour *
        (FORMAT_EFFICIENCY[settings.recording.format] ?? 0.7) *
        (settings.recording.frameRate >= 60 ? 1.2 : 1),
    ),
  );
  const currentMicHint = $derived(
    MIC_PROCESSING_OPTIONS.find((o) => o.value === settings.recording.mic.processing)?.hintKey,
  );

  // ---- C-1 目的地一行摘要＋狀態燈（資料來源＝status/get 快取＋queue/status，訂閱 status/update） ----
  const driveUploadActive = $derived(
    settings.archive.enabled && settings.archive.uploadToDrive && settings.archive.driveAuthEnabled,
  );
  const aiDesktopActive = $derived(
    driveUploadActive && settings.archive.aiDesktop.enabled && !!settings.archive.aiDesktop.folderId,
  );
  const destLabel = $derived(
    aiDesktopActive
      ? t('destAiDesktop', settings.archive.aiDesktop.kbName || settings.archive.aiDesktop.folderName)
      : driveUploadActive
        ? t('destDrive', settings.archive.subfolder || 'Capyture')
        : t('destLocal'),
  );
  /** 狀態燈：ok=綠、warn=黃（過期／後端 down／有待補上傳）、off=灰（純本機） */
  const destLight = $derived.by(() => {
    if ((queueInfo?.pendingUploads ?? 0) > 0) return 'warn';
    if (!driveUploadActive) return 'off';
    if (connStatus?.drive === 'expired') return 'warn';
    if (aiDesktopActive && connStatus?.aiDesktop === 'down') return 'warn';
    return connStatus?.drive === 'ok' ? 'ok' : 'off';
  });
  const destLightTitle = $derived(
    destLight === 'ok' ? t('statusOk') : destLight === 'warn' ? t('statusWarn') : t('statusOff'),
  );
  /** 未設定任何歸檔目的地 → 摘要列變成 3 步驟精靈入口（C-2） */
  const archiveUnconfigured = $derived(!settings.archive.enabled);

  /** 目的地摘要點擊：未設定 → 開精靈；已設定 → 進設定頁並展開歸檔區塊 */
  function onDestRowClick(): void {
    if (archiveUnconfigured) {
      wizardOpen = !wizardOpen;
      if (wizardOpen) {
        wizardStep = 1;
        wizError = null;
      }
      return;
    }
    archiveOpen = true;
    openSettings();
  }

  // ---- 目的地優先 façade：本機／Google Drive／AI Desktop ↔ 機制開關 ----
  // 底層 settings schema 完全不動；精靈步驟①與設定區 segmented control 走同一條寫入路徑。

  type ArchiveDest = 'local' | 'drive' | 'ai';

  /** 目前目的地（selector 選中值）：由機制開關 derived——
   *  aiDesktop.enabled 優先 → uploadToDrive → 本機；精靈完成後自動反映選擇 */
  const archiveDest: ArchiveDest = $derived(
    settings.archive.aiDesktop.enabled ? 'ai' : settings.archive.uploadToDrive ? 'drive' : 'local',
  );

  /** 目的地 → 機制開關：本機＝關上傳＋關 AI；Drive／AI＝開上傳＋開 Drive 連線（AI 再開 aiDesktop）。
   *  本機不動 driveAuthEnabled——已連的 Google 帳號保留，改回 Drive 免重連。切換即落盤。 */
  async function applyArchiveDest(dest: ArchiveDest): Promise<void> {
    settings.archive.uploadToDrive = dest !== 'local';
    settings.archive.aiDesktop.enabled = dest === 'ai';
    if (dest !== 'local') settings.archive.driveAuthEnabled = true;
    await saveSettings($state.snapshot(settings));
    await refreshDriveStatus(); // 連線狀態行／精靈第 2 步的顯示依 driveStatus
  }

  /** 設定區 segmented control 點擊：persist＋復位 AI Desktop 連線卡（含網址預填） */
  async function onDestSelect(dest: ArchiveDest): Promise<void> {
    if (dest === archiveDest) return;
    wizError = null;
    await applyArchiveDest(dest);
    onAiDesktopToggle(); // 清 aiError／aiFolders；選 AI Desktop 時預填既有網址
  }

  // ---- C-2 首次設定精靈：重用既有 connectDrive / connectAiDesktop / 資料夾函式 ----

  /** 第 1 步：選目的地。選本機＝跳過（archive 維持關閉，零設定即可用） */
  async function wizardPickDest(dest: ArchiveDest): Promise<void> {
    if (dest === 'local') {
      wizardOpen = false;
      return;
    }
    wizardDest = dest;
    settings.archive.enabled = true;
    await applyArchiveDest(dest);
    // Google 已連過（例如重跑精靈）→ 直接進第 3 步，省一次點擊
    wizardStep = driveStatus?.connected ? 3 : 2;
  }

  /** 第 2 步：連 Google（重用既有 connectDrive；成功自動前進、失敗原地顯示） */
  async function wizardConnectGoogle(): Promise<void> {
    wizError = null;
    await connectDrive();
    if (driveStatus?.connected) {
      wizardStep = 3;
    } else if (uiError) {
      // 錯誤改在精靈卡內原地顯示（人話），不佔頂部橫幅
      wizError = uiError;
      uiError = null;
    }
  }

  /** 第 2 步（此組建無內建 Google client）：原地貼 Client ID → 走既有的
   *  drive/setClientId（saveSecret 加密路徑，與設定頁同一條）→ 立刻互動授權。 */
  async function wizardSaveClientIdAndConnect(): Promise<void> {
    const value = clientIdInput.trim();
    if (!value || busy) return;
    wizError = null;
    busy = true;
    try {
      await send('background', 'drive/setClientId', { clientId: value });
      clientIdInput = ''; // 與設定頁相同：存檔即清空、不留明文
      await refreshDriveStatus();
    } catch (e) {
      wizError = toMessage(e);
      return;
    } finally {
      busy = false;
    }
    await wizardConnectGoogle();
  }

  function wizardFinish(): void {
    wizardOpen = false;
    // 完成後刷新狀態燈（background 已在 drive/connect 成功時刷新快取）
    void send('background', 'status/get', undefined)
      .then((st) => (connStatus = st))
      .catch(() => {});
  }
</script>

<main data-theme={settings.ui.theme} style="zoom: {FONT_ZOOM[settings.ui.fontScale] ?? 1}">
  <header>
    <img class="logo-img" src={settings.ui.theme === 'capy' ? '/icon/capy-32.png' : '/icon/32.png'} alt="" />
    <h1>{view === 'settings' ? t('settingsTitle') : 'Capyture'}</h1>
    {#if isRecordingPhase}
      <span class="badge" class:paused={sessionState === 'paused'}>
        {sessionState === 'paused' ? t('badgePaused') : t('badgeRec')}
      </span>
    {/if}
    {#if view === 'main'}
      <button class="icon-btn" title={t('settingsTitle')} onclick={openSettings}>
        {#if settings.ui.theme === 'capy'}🐾{:else}<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>{/if}
      </button>
    {:else}
      <button class="icon-btn" title={t('backBtn')} onclick={() => (view = 'main')}>←</button>
    {/if}
  </header>

  {#if uiError || backendError}
    <div class="banner error">
      <span>{uiError ?? errorMessage((backendError?.code ?? 'UNKNOWN') as ErrCode)}</span>
      <button class="link" onclick={dismissError}>{t('gotIt')}</button>
    </div>
  {/if}

  {#if view === 'main' && driveUploadActive && connStatus?.drive === 'expired'}
    <!-- C-6 pre-flight 提示：非阻斷、一鍵重連；錄影照常進行並自動補上傳 -->
    <div class="banner warn">
      <span>{t('driveExpiredHint')}</span>
      <button class="link" disabled={busy} onclick={connectDrive}>{t('reconnectBtn')}</button>
    </div>
  {/if}

  {#if snapshot?.lastResult && sessionState === 'idle'}
    <div class="banner success">
      {t('savedBanner', snapshot.lastResult.fileName, formatSize(snapshot.lastResult.sizeBytes))}
      {#if snapshot.lastResult.driveLink}
        <a class="banner-link" href={snapshot.lastResult.driveLink} target="_blank" rel="noreferrer">
          {t('openInDrive')}
        </a>
      {/if}
      {#if snapshot.lastResult.uploadQueued}
        <!-- C-3：上傳沒完成但錄影安全——已排入補上傳，連線恢復後自動重傳 -->
        <div style="font-size: 11px; opacity: 0.9; margin-top: 2px;">{t('uploadQueuedLine')}</div>
      {/if}
      {#if snapshot.lastResult.aiDesktop?.queued}
        <!-- AI Desktop 回流：轉錄已排入＋配對到的會議與 tags（自動同步，零操作） -->
        <div style="font-size: 11px; opacity: 0.9; margin-top: 2px;">
          {snapshot.lastResult.aiDesktop.matchedTitle
            ? t('aiDesktopQueuedMatched', snapshot.lastResult.aiDesktop.matchedTitle)
            : t('aiDesktopQueuedLine')}
          {#if snapshot.lastResult.aiDesktop.tags.length > 0}
            <span style="opacity: 0.8">（{snapshot.lastResult.aiDesktop.tags.join('、')}）</span>
          {/if}
        </div>
      {/if}
    </div>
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

  {#if view === 'main'}
  {#if sessionState === 'countdown'}
    <section class="card center">
      <div class="count">{snapshot?.countdownRemaining ?? ''}</div>
      <button class="secondary" onclick={() => act('session/cancelCountdown')}>{t('cancel')}</button>
    </section>
  {:else if isRecordingPhase}
    <section class="card">
      <div class="stats">
        <span class="timer">{formatDuration(snapshot?.stats?.durationMs ?? 0)}</span>
        <span class="size">{formatSize(snapshot?.stats?.bytesWritten ?? 0)}</span>
      </div>
      <div class="tab-title" title={snapshot?.recordingTab?.title}>
        {snapshot?.recordingTab?.title ?? ''}
      </div>
      {#if degraded.includes('MIC_FAILED')}
        <div class="chip">{t('chipMicFailed')}</div>
      {/if}
      {#if degraded.includes('FORMAT_FALLBACK')}
        <div class="chip">{t('chipFormatFallback')}</div>
      {/if}
      {#if degraded.includes('TAB_AUDIO_MISSING')}
        <div class="chip">{t('chipTabAudioMissing')}</div>
      {/if}
      <div class="controls">
        {#if sessionState === 'recording'}
          <button class="secondary" disabled={busy} title={t('shortcutsHint')} onclick={() => act('session/pause')}>{t('pause')}</button>
        {:else}
          <button class="secondary" disabled={busy} title={t('shortcutsHint')} onclick={() => act('session/resume')}>{t('resume')}</button>
        {/if}
        <button class="stop" disabled={busy} title={t('shortcutsHint')} onclick={() => act('session/stop')}>{t('stopSave')}</button>
      </div>
    </section>
  {:else if sessionState === 'stopping' || sessionState === 'saving'}
    <section class="card center">
      <div class="spinner"></div>
      <div class="dim">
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
    </section>
  {:else}
    <section class="card">
      <div class="tab-title" title={activeTab?.title}>{activeTab?.title ?? t('loading')}</div>
      {#if noAudioSelected}
        <div class="banner warn">
          {t('noAudioWarn')}{#if noAudioConfirmed}{t('noAudioWarnAgain')}{/if}
        </div>
      {/if}
      <button
        class="record"
        disabled={busy || !activeTab}
        title={t('hintSwitchTab')}
        onclick={startRecording}
      >
        {noAudioSelected && noAudioConfirmed ? t('confirmNoAudioBtn') : t('startRecord')}
      </button>

      <!-- C-1 目的地一行摘要＋狀態燈：打開就知道「按下去會存到哪、能不能用」。
           資料全來自 background 快取（毫秒級，無 spinner）；點擊展開歸檔設定／精靈 -->
      <button class="dest-row" title={archiveUnconfigured ? t('wizEntry') : t('destChangeHint')} onclick={onDestRowClick}>
        {#if archiveUnconfigured}
          <span class="dest-dot off">●</span>
          <span class="dest-text">{t('wizEntry')}</span>
        {:else}
          <span class="dest-dot {destLight}" title={destLightTitle}>●</span>
          <span class="dest-text">{t('destSaveTo')}{destLabel}</span>
        {/if}
        <span class="chev-sm">▾</span>
      </button>
      {#if (queueInfo?.pendingUploads ?? 0) > 0}
        <div class="dest-pending">{t('pendingUploads', queueInfo?.pendingUploads ?? 0)}</div>
      {/if}

      <details class="inline-collapse">
        <summary>{t('fileMetaSummary')}<span class="chev-sm">▾</span></summary>
        <div class="inline-body">
          <label class="field">
            {t('fileNameLabel')}
            <input class="text" bind:value={fileBase} placeholder={t('fileNamePh')} />
          </label>
          {#if settings.archive.enabled}
            <div class="meta-grid">
              <input class="text" placeholder={t('meetingIdPh')} bind:value={metaMeetingId} />
              <input class="text" placeholder={t('projectPh')} bind:value={metaProject} />
            </div>
          {/if}
        </div>
      </details>
    </section>

    {#if wizardOpen}
      <!-- C-2 首次設定精靈（輕量版）：3 步驟卡，全部重用既有連線／資料夾函式，
           隨時可「跳過（先存本機）」——跳過＝零設定的本機 happy path -->
      <section class="card wizard">
        <h2>{t('wizTitle')}</h2>
        {#if wizardStep === 1}
          <div class="sub-title">{t('wizStep1')}</div>
          <div class="wiz-dests">
            <button class="secondary small" onclick={() => wizardPickDest('ai')}>{t('wizDestAi')}</button>
            <button class="secondary small" onclick={() => wizardPickDest('drive')}>{t('wizDestDrive')}</button>
            <button class="secondary small" onclick={() => wizardPickDest('local')}>{t('wizDestLocal')}</button>
          </div>
        {:else if wizardStep === 2}
          <div class="sub-title">
            {t('wizStep2')}
            {#if driveStatus && !driveStatus.configured && !driveStatus.hasCustomId}
              <span class="info" title={t('wizClientIdHelp')}>?</span>
            {/if}
          </div>
          {#if driveStatus?.connected}
            <div class="hint ok-text">{t('wizConnected')}</div>
            <div class="btn-row">
              <button class="small primary" onclick={() => (wizardStep = 3)}>{t('wizNext')}</button>
            </div>
          {:else if driveStatus && !driveStatus.configured && !driveStatus.hasCustomId}
            <!-- 無內建 Google client：原地貼 Client ID（同設定頁的加密儲存路徑），存好立刻連結 -->
            <input
              class="text"
              type="password"
              autocomplete="off"
              spellcheck="false"
              placeholder={t('clientIdPh')}
              bind:value={clientIdInput}
              disabled={busy}
              onkeydown={(e) => e.key === 'Enter' && wizardSaveClientIdAndConnect()}
            />
            <button
              class="secondary small"
              disabled={busy || !clientIdInput.trim()}
              onclick={wizardSaveClientIdAndConnect}
            >
              {t('connectBtn')}
            </button>
          {:else}
            <button class="secondary small" disabled={busy} onclick={wizardConnectGoogle}>{t('connectBtn')}</button>
          {/if}
          {#if wizError}
            <div class="hint warn-text">{wizError}</div>
          {/if}
        {:else if wizardDest === 'ai'}
          <div class="sub-title">{t('wizStep3Ai')}</div>
          {#if settings.archive.aiDesktop.folderId}
            <div class="hint ok-text">
              {t('aiDesktopLinked', settings.archive.aiDesktop.folderName, settings.archive.aiDesktop.kbName)}
            </div>
            <div class="btn-row">
              <button class="small primary" onclick={wizardFinish}>{t('wizDone')}</button>
            </div>
          {:else}
            <!-- 重用既有 AI Desktop 連線流程：網址 → 選/建 KB 資料夾 -->
            <input
              type="text"
              placeholder={t('aiDesktopUrlPh')}
              bind:value={aiUrlInput}
              disabled={aiBusy}
              onkeydown={(e) => e.key === 'Enter' && connectAiDesktop()}
            />
            <button class="secondary small" disabled={aiBusy || !aiUrlInput.trim()} onclick={connectAiDesktop}>
              {aiBusy ? t('aiDesktopConnecting') : t('aiDesktopConnect')}
            </button>
            {#if aiFolders}
              <div class="hint">{aiFolders.length === 0 ? t('aiDesktopNoFolders') : t('aiDesktopPickFolder')}</div>
              {#each aiFolders as f (f.folder_id)}
                <button class="secondary small" onclick={() => selectAiFolder(f)}>
                  {f.folder_name}（{f.kb_name}）
                </button>
              {/each}
              <input
                type="text"
                placeholder={t('aiDesktopNewFolderPh')}
                bind:value={aiNewFolderName}
                disabled={aiCreating}
                onkeydown={(e) => e.key === 'Enter' && createAiFolder()}
              />
              <button class="secondary small" disabled={aiCreating || !aiNewFolderName.trim()} onclick={createAiFolder}>
                {aiCreating ? t('aiDesktopCreating') : t('aiDesktopCreate')}
              </button>
            {/if}
            {#if aiError}
              <div class="hint" style="color: var(--danger, #e5484d)">{aiError}</div>
            {/if}
          {/if}
        {:else}
          <div class="sub-title">{t('wizStep3Drive', settings.archive.subfolder || 'Capyture')}</div>
          <div class="btn-row">
            <button class="small primary" onclick={wizardFinish}>{t('wizDone')}</button>
          </div>
        {/if}
        <div class="divider"></div>
        <button class="link" onclick={() => (wizardOpen = false)}>{t('wizSkip')}</button>
      </section>
    {/if}
  {/if}

  <!-- 音訊 -->
  <section class="card">
    <h2>{t('audioTitle')}</h2>

    <div class="source">
      <div class="source-head">
        <label class="toggle">
          <input
            type="checkbox"
            bind:checked={settings.recording.tabAudio.enabled}
            disabled={!canEditConfig}
            onchange={scheduleSave}
          />
          {t('tabAudioLabel')}
        </label>
        <span class="gain-val" class:dim={!settings.recording.tabAudio.enabled}>
          {Math.round(settings.recording.tabAudio.gain * 100)}%
        </span>
      </div>
      <input
        class="slider"
        type="range"
        min="0"
        max="2"
        step="0.05"
        value={settings.recording.tabAudio.gain}
        disabled={!settings.recording.tabAudio.enabled}
        oninput={(e) => onGainInput('tab', Number(e.currentTarget.value))}
      />
      <VolumeMeter
        level={levels.tab}
        active={settings.recording.tabAudio.enabled && (isRecordingPhase || tabPreviewActive)}
      />
    </div>

    <div class="source">
      <div class="source-head">
        <label class="toggle">
          <input
            type="checkbox"
            bind:checked={settings.recording.mic.enabled}
            disabled={!canEditConfig}
            onchange={scheduleSave}
          />
          {t('micLabel')}
        </label>
        <span class="gain-val" class:dim={!settings.recording.mic.enabled}>
          {Math.round(settings.recording.mic.gain * 100)}%
        </span>
      </div>
      <input
        class="slider"
        type="range"
        min="0"
        max="2"
        step="0.05"
        value={settings.recording.mic.gain}
        disabled={!settings.recording.mic.enabled}
        oninput={(e) => onGainInput('mic', Number(e.currentTarget.value))}
      />
      <VolumeMeter
        level={isRecordingPhase ? levels.mic : micPreviewLevel}
        active={settings.recording.mic.enabled && (isRecordingPhase || micGranted)}
      />

      {#if settings.recording.mic.enabled}
        {#if !micGranted}
          <button class="secondary small" onclick={requestMicPermission}>{t('grantMic')}</button>
        {:else}
          <select
            class="full"
            disabled={!canEditConfig}
            bind:value={settings.recording.mic.deviceId}
            onchange={scheduleSave}
          >
            <option value={null}>{t('defaultDevice')}</option>
            {#each micDevices as d (d.deviceId)}
              <option value={d.deviceId}>{d.label || t('micNameFallback')}</option>
            {/each}
          </select>
          <select
            class="full"
            disabled={!canEditConfig}
            bind:value={settings.recording.mic.processing}
            title={(currentMicHint ? t(currentMicHint) : '') + t('micModeHintSuffix')}
            onchange={scheduleSave}
          >
            {#each MIC_PROCESSING_OPTIONS as o (o.value)}
              <option value={o.value}>{t(o.labelKey)}</option>
            {/each}
          </select>
          <!-- 模式說明改為 hover tooltip，減少版面文字 -->
        {/if}
      {/if}
    </div>
  </section>
  {:else}

  <!-- 主題 -->
  <section class="card">
    <h2>{t('themeLabel')}</h2>
    <div class="themes">
      {#each THEMES as th (th.id)}
        <button
          class="theme-swatch"
          class:active={settings.ui.theme === th.id}
          style="background: {th.bg};"
          title={t(th.nameKey)}
          onclick={() => {
            settings.ui.theme = th.id;
            applyActionIcon(th.id);
            scheduleSave();
          }}
        >
          <span class="theme-dot" style="background: {th.accent};"></span>
        </button>
      {/each}
    </div>
    <div class="divider"></div>
    <div class="sub-title">{t('fontSizeLabel')}</div>
    <div class="fs-row">
      <button
        class="fs-btn"
        class:active={settings.ui.fontScale === 'std'}
        title={t('fsStd')}
        onclick={() => {
          settings.ui.fontScale = 'std';
          scheduleSave();
        }}>A</button
      >
      <button
        class="fs-btn fs-l"
        class:active={settings.ui.fontScale === 'lg'}
        title={t('fsLg')}
        onclick={() => {
          settings.ui.fontScale = 'lg';
          scheduleSave();
        }}>A</button
      >
      <button
        class="fs-btn fs-xl"
        class:active={settings.ui.fontScale === 'xl'}
        title={t('fsXl')}
        onclick={() => {
          settings.ui.fontScale = 'xl';
          scheduleSave();
        }}>A</button
      >
    </div>
    <div class="divider"></div>
    <div class="sub-title">{t('languageLabel')}</div>
    <select
      class="full"
      value={settings.ui.language}
      onchange={(e) => {
        settings.ui.language = e.currentTarget.value;
        setLocale(settings.ui.language);
        localeRev++;
        scheduleSave();
      }}
    >
      <option value="auto">{t('langAuto')}</option>
      {#each LOCALE_OPTIONS as lo (lo.id)}
        <option value={lo.id}>{lo.native}</option>
      {/each}
    </select>
  </section>

  <!-- 會議歸檔（收合，可選功能；點主畫面目的地摘要會自動展開） -->
  <details class="card collapse" bind:open={archiveOpen}>
    <summary><span class="sum-title">{t('archiveTitle')}</span><span class="chev">▾</span></summary>
    <div class="collapse-body">
      <label class="toggle">
        <input type="checkbox" bind:checked={settings.archive.enabled} onchange={scheduleSave} />
        {t('archiveEnable')}
      </label>

      {#if settings.archive.enabled}
        <!-- 目的地優先（façade）：三選一 segmented control，與精靈步驟①同一語言。
             機制開關（uploadToDrive × driveAuthEnabled × aiDesktop.enabled）不再直接暴露，
             統一由 applyArchiveDest 寫入；沒選到的目的地欄位一律不渲染 -->
        <div class="sub-title">{t('destWhereTitle')}</div>
        <div class="seg-row" role="radiogroup" aria-label={t('destWhereTitle')}>
          <button
            class="seg-btn"
            class:active={archiveDest === 'local'}
            role="radio"
            aria-checked={archiveDest === 'local'}
            onclick={() => onDestSelect('local')}
          >
            {t('destSegLocal')}
          </button>
          <button
            class="seg-btn"
            class:active={archiveDest === 'drive'}
            role="radio"
            aria-checked={archiveDest === 'drive'}
            onclick={() => onDestSelect('drive')}
          >
            {t('destSegDrive')}
          </button>
          <button
            class="seg-btn"
            class:active={archiveDest === 'ai'}
            role="radio"
            aria-checked={archiveDest === 'ai'}
            onclick={() => onDestSelect('ai')}
          >
            {t('destSegAi')}
          </button>
        </div>

        {#if archiveDest !== 'local'}
          <!-- Google 連線狀態行：已連線→帳號＋狀態燈；未連線→原地「連結」；
               完全沒有 client（mode none）→ 原地貼 Client ID，重用精靈步驟②的
               wizardSaveClientIdAndConnect（同一條加密儲存＋互動授權路徑） -->
          {#if driveStatus?.connected}
            <div class="conn-row">
              <span class="dest-dot {connStatus?.drive === 'expired' ? 'warn' : 'ok'}" title={connStatus?.drive === 'expired' ? t('statusWarn') : t('statusOk')}>●</span>
              <span class="conn-text" title={driveStatus.email ?? ''}>{driveStatus.email ?? t('wizConnected')}</span>
              {#if connStatus?.drive === 'expired'}
                <button class="mini" disabled={busy} onclick={connectDrive}>{t('reconnectBtn')}</button>
              {/if}
            </div>
          {:else if driveStatus && !driveStatus.configured && !driveStatus.hasCustomId}
            <div class="conn-row">
              <span class="dest-dot off" title={t('statusOff')}>●</span>
              <input
                class="text"
                type="password"
                autocomplete="off"
                spellcheck="false"
                placeholder={t('clientIdPh')}
                bind:value={clientIdInput}
                disabled={busy}
                onkeydown={(e) => e.key === 'Enter' && wizardSaveClientIdAndConnect()}
              />
              <span class="info" title={t('wizClientIdHelp')}>?</span>
            </div>
            <div class="btn-row">
              <button
                class="small primary"
                disabled={busy || !clientIdInput.trim()}
                onclick={wizardSaveClientIdAndConnect}
              >
                {t('connectBtn')}
              </button>
            </div>
          {:else}
            <div class="conn-row">
              <span class="dest-dot off" title={t('statusOff')}>●</span>
              <button class="secondary small" disabled={busy} onclick={connectDrive}>{t('connectBtn')}</button>
            </div>
          {/if}
          {#if wizError}
            <div class="hint warn-text">{wizError}</div>
          {/if}
        {/if}

        {#if archiveDest === 'ai'}
          <!-- AI Desktop 既有三步連線卡：網址＋測試 → 資料夾下拉／新建 → 已連結摘要 -->
          <div class="sub-title">AI Desktop<span class="info" title={t('aiDesktopInfo')}>?</span></div>
          {#if settings.archive.aiDesktop.folderId}
            <div class="hint">
              {t('aiDesktopLinked', settings.archive.aiDesktop.folderName, settings.archive.aiDesktop.kbName)}
              <button class="secondary small" onclick={changeAiFolder}>{t('aiDesktopChange')}</button>
            </div>
          {:else}
            <input
              type="text"
              placeholder={t('aiDesktopUrlPh')}
              bind:value={aiUrlInput}
              disabled={aiBusy}
              onkeydown={(e) => e.key === 'Enter' && connectAiDesktop()}
            />
            <button class="secondary small" disabled={aiBusy || !aiUrlInput.trim()} onclick={connectAiDesktop}>
              {aiBusy ? t('aiDesktopConnecting') : t('aiDesktopConnect')}
            </button>
            {#if aiFolders}
              <div class="hint">{aiFolders.length === 0 ? t('aiDesktopNoFolders') : t('aiDesktopPickFolder')}</div>
              {#each aiFolders as f (f.folder_id)}
                <button class="secondary small" onclick={() => selectAiFolder(f)}>
                  {f.folder_name}（{f.kb_name}）
                </button>
              {/each}
              <!-- ＋ 新增：後端一步建立 Drive 資料夾＋KB，建立後直接選用 -->
              <input
                type="text"
                placeholder={t('aiDesktopNewFolderPh')}
                bind:value={aiNewFolderName}
                disabled={aiCreating}
                onkeydown={(e) => e.key === 'Enter' && createAiFolder()}
              />
              <button class="secondary small" disabled={aiCreating || !aiNewFolderName.trim()} onclick={createAiFolder}>
                {aiCreating ? t('aiDesktopCreating') : t('aiDesktopCreate')}
              </button>
            {/if}
            {#if aiError}
              <div class="hint" style="color: var(--danger, #e5484d)">{aiError}</div>
            {/if}
          {/if}
        {:else}
          <label class="field">
            {t('subfolderLabel')}
            <input class="text" bind:value={settings.archive.subfolder} onchange={scheduleSave} placeholder="Capyture" />
          </label>
        {/if}

        <!-- 進階（單一收合區，預設收合）：sidecar、錄後開資料夾、手動 Drive 連結清單、
             自訂 OAuth client——原「歸檔進階選項」＋「Drive 連線（進階）」兩區合併 -->
        <details class="inline-collapse advanced">
          <summary>{t('archiveAdvTitle')}<span class="chev-sm">▾</span></summary>
          <div class="inline-body">
            <label class="toggle sub no-margin">
              <input type="checkbox" bind:checked={settings.archive.writeSidecar} onchange={scheduleSave} />
              {t('sidecarShort')}
              <span class="info" title={t('sidecarToggle')}>?</span>
            </label>

            <label class="toggle sub no-margin">
              <input type="checkbox" bind:checked={settings.archive.openDriveAfterSave} onchange={scheduleSave} />
              {t('openAfterSaveShort')}
              <span class="info" title={t('openAfterSave')}>?</span>
            </label>

            <div class="divider"></div>

            <div class="sub-title">
              {t('driveLinksTitle', settings.archive.driveLinks.length, MAX_DRIVE_LINKS)}
              <span class="info" title={t('driveDesktopHint', settings.archive.subfolder || 'Capyture')}>?</span>
            </div>

            {#if settings.archive.driveLinks.length > 0}
              <div class="links">
                {#each settings.archive.driveLinks as l (l.url)}
                  <div class="link-row">
                    <input
                      type="radio"
                      name="activeLink"
                      value={l.url}
                      bind:group={settings.archive.activeDriveLink}
                      onchange={scheduleSave}
                    />
                    {#if classifyDriveUrl(l.url).level === 'ok'}
                      <span class="ok-dot" title={t('linkOkFolder')}>✓</span>
                    {:else}
                      <span class="warn-dot" title={t(classifyDriveUrl(l.url).msgKey)}>!</span>
                    {/if}
                    <a class="link-name" href={l.url} target="_blank" rel="noreferrer" title={l.url}>
                      {l.name || l.url}
                    </a>
                    <button class="mini danger" title={t('removeTitle')} onclick={() => removeLink(l.url)}>✕</button>
                  </div>
                {/each}
              </div>
            {/if}

            {#if settings.archive.driveLinks.length < MAX_DRIVE_LINKS}
              <div class="add-link">
                <input class="text" placeholder={t('linkNamePh')} bind:value={newLinkName} />
                <input class="text" placeholder={t('linkUrlPh')} bind:value={newLinkUrl} />
                {#if newLinkStatus}
                  <div
                    class="hint"
                    class:warn-text={newLinkStatus.level !== 'ok'}
                    class:ok-text={newLinkStatus.level === 'ok'}
                  >
                    {t(newLinkStatus.msgKey)}
                  </div>
                {/if}
                <div class="btn-row">
                  <button
                    class="small"
                    disabled={!newLinkUrl.trim() || newLinkStatus?.level === 'bad'}
                    title={t('verifyTitleAttr')}
                    onclick={() => verifyLink(newLinkUrl.trim())}
                  >
                    {t('verifyOpen')}
                  </button>
                  <button class="small primary" disabled={!newLinkUrl.trim()} onclick={addLink}>{t('add')}</button>
                </div>
              </div>
            {/if}
            {#if linkHint}
              <div class="hint warn-text">{linkHint}</div>
            {/if}

            <div class="divider"></div>

            <!-- 自訂 OAuth Client ID：已連線後想換 client／Google Cloud 專案時使用 -->
            <div class="sub-title">
              {t('customClientIdTitle')}
              <span class="info" title={t('customClientIdHint')}>?</span>
            </div>
            {#if driveStatus?.hasCustomId}
              <div class="id-row">
                <span class="hint">{t('clientIdSaved', driveStatus.customTail ?? '')}</span>
                <button class="mini danger" title={t('removeTitle')} disabled={busy} onclick={clearClientId}>✕</button>
              </div>
            {:else}
              <input
                class="text"
                type="password"
                autocomplete="off"
                spellcheck="false"
                placeholder={t('clientIdPh')}
                bind:value={clientIdInput}
              />
              <div class="btn-row">
                <button class="small primary" disabled={busy || !clientIdInput.trim()} onclick={saveClientId}>
                  {t('save')}
                </button>
              </div>
            {/if}
          </div>
        </details>
      {/if}
    </div>
  </details>

  <!-- 進階設定（收合） -->
  <details class="card collapse">
    <summary><span class="sum-title">{t('advancedTitle')}</span><span class="chev">▾</span></summary>
    <div class="collapse-body">
      <div class="grid">
        <label>
          {t('resolutionLabel')}
          <select disabled={!canEditConfig} value={resolutionValue} onchange={(e) => setResolution(e.currentTarget.value)}>
            <option value="1280x720">720p</option>
            <option value="1920x1080">1080p</option>
            <option value="2560x1440">1440p</option>
          </select>
        </label>
        <label>
          {t('fpsLabel')}
          <select disabled={!canEditConfig} bind:value={settings.recording.frameRate} onchange={scheduleSave}>
            <option value={30}>30</option>
            <option value={60}>60</option>
          </select>
        </label>
        <label>
          {t('videoBitrateLabel')}
          <select disabled={!canEditConfig} bind:value={settings.recording.videoBitsPerSecond} onchange={scheduleSave}>
            <option value={1_000_000}>1 Mbps</option>
            <option value={2_000_000}>2 Mbps</option>
            <option value={4_000_000}>4 Mbps</option>
            <option value={8_000_000}>8 Mbps</option>
            <option value={12_000_000}>12 Mbps</option>
            <option value={16_000_000}>16 Mbps</option>
          </select>
        </label>
        <label>
          {t('audioBitrateLabel')}
          <select disabled={!canEditConfig} bind:value={settings.recording.audioBitsPerSecond} onchange={scheduleSave}>
            <option value={128_000}>128 kbps</option>
            <option value={192_000}>192 kbps</option>
            <option value={256_000}>256 kbps</option>
          </select>
        </label>
        <label>
          {t('formatLabel')}
          <select disabled={!canEditConfig} bind:value={settings.recording.format} onchange={scheduleSave}>
            {#each FORMAT_OPTIONS as opt (opt.value)}
              <option value={opt.value} disabled={!formatSupport[opt.value]}>
                {t(opt.labelKey)}{formatSupport[opt.value] ? '' : t('fmtUnsupported')}
              </option>
            {/each}
          </select>
        </label>
        <label>
          {t('countdownLabel')}
          <select disabled={!canEditConfig} bind:value={settings.recording.countdownSec} onchange={scheduleSave}>
            <option value={0}>{t('countdownOff')}</option>
            <option value={3}>{t('sec3')}</option>
            <option value={5}>{t('sec5')}</option>
          </select>
        </label>
        <label class="checkbox-cell">
          <span>&nbsp;</span>
          <span class="toggle sub no-margin">
            <input
              type="checkbox"
              bind:checked={settings.recording.askWhereToSave}
              disabled={!canEditConfig}
              onchange={scheduleSave}
            />
            {t('askWhereToSave')}
          </span>
        </label>
      </div>

      <div class="divider"></div>
      <div class="hint">
        {t('estSize', estTypicalGbPerHour.toFixed(1), estCapGbPerHour.toFixed(1))}
        <span class="info" title={t('shortcutsHint')}>?</span>
      </div>
    </div>
  </details>

  <!-- 會議錄影提醒（收合） -->
  <details class="card collapse">
    <summary><span class="sum-title">{t('promptTitle')}</span><span class="chev">▾</span></summary>
    <div class="collapse-body">
      <label class="toggle">
        <input type="checkbox" bind:checked={settings.meetingPrompt.enabled} onchange={scheduleSave} />
        {t('promptEnable')}
        <span class="info" title={t('promptHint')}>?</span>
      </label>
      {#if settings.meetingPrompt.enabled}
        <textarea
          class="patterns"
          rows="4"
          spellcheck="false"
          placeholder={t('patternsPh')}
          value={patternsText}
          onchange={(e) => onPatternsChange(e.currentTarget.value)}
        ></textarea>
      {/if}
    </div>
  </details>
  {/if}
</main>

<style>
  :global(body) {
    margin: 0;
    font-family: 'Segoe UI', 'Noto Sans TC', system-ui, sans-serif;
    background: var(--bg);
  }
  main {
    --bg: #18181c;
    --card: #232329;
    --card-inset: #1d1d22;
    --border: #32323a;
    --text: #e7e7ec;
    --text-dim: #9a9aa4;
    --text-faint: #71717a;
    --accent: #e53935;
    --accent-hover: #ef5350;
    --capy: #b08968;
    --ok: #a5d6a7;
    --warn: #ffcc80;
    --btn: #34343c;
    --btn-hover: #3d3d46;
    --hover: #28282f;
    --chev-bg: #2b2b33;
    --err-bg: #3a1f22;
    --err-fg: #ff8a80;
    --okb-bg: #1e2f22;
    --warnb-bg: #332a1a;
    --danger-bg: #4a2326;
    --radius: 10px;
    --radius-sm: 7px;

    width: 380px;
    padding: 12px 14px 14px;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 10px;
    color: var(--text);
    background: var(--bg);
  }

  /* ---------- 主題 ---------- */
  main[data-theme='capy'] {
    --bg: #f6ecdd;
    --card: #fffaf1;
    --card-inset: #f6eede;
    --border: #e7d6bd;
    --text: #4a3b30;
    --text-dim: #8a7461;
    --text-faint: #ab9682;
    --accent: #e8826b;
    --accent-hover: #ef987f;
    --capy: #b08968;
    --btn: #efe2cd;
    --btn-hover: #e8d8bf;
    --hover: #f2e7d3;
    --chev-bg: #eee0c9;
    --err-bg: #fcebe7;
    --err-fg: #c0564a;
    --okb-bg: #ebf3e4;
    --ok: #5d8a4e;
    --warnb-bg: #f9efd8;
    --warn: #a87b2d;
    --danger-bg: #f7e0da;
    --radius: 14px;
    --radius-sm: 10px;
  }
  main[data-theme='light'] {
    --bg: #f4f4f6;
    --card: #ffffff;
    --card-inset: #f0f0f3;
    --border: #dcdce2;
    --text: #26262b;
    --text-dim: #5f5f6a;
    --text-faint: #8d8d98;
    --capy: #b08968;
    --btn: #e8e8ec;
    --btn-hover: #dedee4;
    --hover: #ececf0;
    --chev-bg: #e4e4e9;
    --err-bg: #fdebea;
    --err-fg: #c62828;
    --okb-bg: #e8f4e9;
    --ok: #2e7d32;
    --warnb-bg: #fdf3e0;
    --warn: #b26a00;
    --danger-bg: #fbe2e0;
  }
  main[data-theme='ocean'] {
    --bg: #101723;
    --card: #18222f;
    --card-inset: #131c28;
    --border: #2a3a4d;
    --text: #e3ecf5;
    --text-dim: #93a7bb;
    --text-faint: #6b7f93;
    --capy: #4aa3df;
    --btn: #233242;
    --btn-hover: #2c3e51;
    --hover: #1d2937;
    --chev-bg: #1f2d3c;
  }
  main[data-theme='forest'] {
    --bg: #121a14;
    --card: #1a241c;
    --card-inset: #151f17;
    --border: #2e4032;
    --text: #e4eee6;
    --text-dim: #9ab3a0;
    --text-faint: #708c78;
    --capy: #6cae7d;
    --btn: #243528;
    --btn-hover: #2d4131;
    --hover: #1f2c21;
    --chev-bg: #213024;
  }
  main[data-theme='sakura'] {
    --bg: #faf2f4;
    --card: #ffffff;
    --card-inset: #f7e9ed;
    --border: #ecd5dc;
    --text: #3a2e33;
    --text-dim: #7d6670;
    --text-faint: #a48e98;
    --accent: #e0507a;
    --accent-hover: #e96e91;
    --capy: #d98aa3;
    --btn: #f3e2e7;
    --btn-hover: #eed6dd;
    --hover: #f5e7eb;
    --chev-bg: #f0dde3;
    --err-bg: #fdeaea;
    --err-fg: #c62828;
    --okb-bg: #eaf4ec;
    --ok: #2e7d32;
    --warnb-bg: #fbf1df;
    --warn: #b26a00;
    --danger-bg: #f9dfe3;
  }

  header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 2px;
  }
  .logo-img {
    width: 22px;
    height: 22px;
    border-radius: 6px;
  }
  h1 {
    font-size: 17px;
    font-weight: 600;
    margin: 0;
    flex: 1;
    letter-spacing: 0.2px;
  }
  .badge {
    background: var(--accent);
    color: #fff;
    font-size: 13px;
    font-weight: 700;
    padding: 2px 9px;
    border-radius: 10px;
    animation: pulse 1.5s infinite;
  }
  .badge.paused {
    background: #fb8c00;
    animation: none;
  }
  @keyframes pulse {
    50% {
      opacity: 0.55;
    }
  }

  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .card.center {
    align-items: center;
  }
  h2 {
    font-size: 13px;
    font-weight: 600;
    margin: 0;
    color: var(--text-dim);
    text-transform: uppercase;
    letter-spacing: 0.8px;
  }
  .sum-title {
    font-size: 15px;
    font-weight: 600;
    color: var(--text);
    letter-spacing: 0.4px;
  }
  .divider {
    height: 1px;
    background: var(--border);
    margin: 2px 0;
  }

  details.collapse {
    display: block;
    padding: 0;
  }
  details.collapse summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 12px 12px 14px;
    cursor: pointer;
    list-style: none;
    user-select: none;
    border-radius: var(--radius);
    transition: background 0.12s ease;
  }
  details.collapse summary::-webkit-details-marker {
    display: none;
  }
  details.collapse summary:hover {
    background: var(--hover);
  }
  details.collapse summary:hover .chev {
    color: var(--text);
    border-color: var(--capy);
  }
  .chev {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: var(--card-inset);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-size: 15px;
    line-height: 1;
    transition:
      transform 0.18s ease,
      background 0.12s ease,
      color 0.12s ease,
      border-color 0.12s ease;
  }
  details[open] .chev {
    transform: rotate(180deg);
    background: var(--capy);
    border-color: var(--capy);
    color: #fff;
  }
  details[open] summary {
    border-radius: var(--radius) var(--radius) 0 0;
  }
  .collapse-body {
    padding: 0 14px 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .banner {
    border-radius: var(--radius-sm);
    padding: 8px 10px;
    font-size: 14px;
    line-height: 1.55;
  }
  .banner.error {
    background: var(--err-bg);
    color: var(--err-fg, #ff8a80);
    display: flex;
    justify-content: space-between;
    gap: 8px;
    align-items: center;
  }
  .banner.success {
    background: var(--okb-bg);
    color: var(--ok);
  }
  .banner.warn {
    background: var(--warnb-bg);
    color: var(--warn);
  }
  .banner-link {
    display: block;
    margin-top: 4px;
    color: var(--ok);
    font-weight: 600;
  }
  .progress {
    width: 100%;
    height: 6px;
    border-radius: 3px;
    background: var(--card-inset);
    overflow: hidden;
  }
  .progress-fill {
    height: 100%;
    background: #1e88e5;
    border-radius: 3px;
    transition: width 0.3s ease;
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

  .count {
    font-size: 44px;
    font-weight: 700;
    color: var(--accent);
    line-height: 1.1;
  }
  .tab-title {
    font-size: 14px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .stats {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
  }
  .timer {
    font-size: 28px;
    font-variant-numeric: tabular-nums;
    font-weight: 600;
  }
  .size {
    font-size: 15px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .controls {
    display: flex;
    gap: 8px;
  }
  .meta-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }

  .inline-collapse summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 10px;
    background: var(--card-inset);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: 14px;
    color: var(--text-dim);
    cursor: pointer;
    list-style: none;
    user-select: none;
    transition:
      color 0.12s ease,
      border-color 0.12s ease;
  }
  .inline-collapse summary::-webkit-details-marker {
    display: none;
  }
  .inline-collapse summary:hover {
    color: var(--text);
    border-color: var(--capy);
  }
  .inline-collapse summary:hover .chev-sm {
    color: var(--text);
  }
  .chev-sm {
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: var(--chev-bg);
    color: var(--text-dim);
    font-size: 13px;
    line-height: 1;
    transition:
      transform 0.18s ease,
      background 0.12s ease,
      color 0.12s ease;
  }
  .inline-collapse[open] .chev-sm {
    transform: rotate(180deg);
    background: var(--capy);
    color: #fff;
  }
  .inline-collapse[open] summary {
    color: var(--text);
  }
  .inline-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 8px;
  }

  button {
    border: none;
    border-radius: var(--radius-sm);
    padding: 9px 12px;
    font-size: 15px;
    font-family: inherit;
    cursor: pointer;
    background: var(--btn);
    color: var(--text);
    transition: background 0.12s ease;
  }
  button:hover:not(:disabled) {
    background: var(--btn-hover);
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  button.record {
    background: var(--accent);
    color: #fff;
    font-weight: 600;
    font-size: 16px;
    padding: 11px 12px;
  }
  button.record:hover:not(:disabled) {
    background: var(--accent-hover);
  }
  button.stop {
    background: var(--accent);
    color: #fff;
    font-weight: 600;
    flex: 1;
  }
  button.stop:hover:not(:disabled) {
    background: var(--accent-hover);
  }
  button.small {
    padding: 7px 10px;
    font-size: 14px;
  }
  button.small.primary {
    background: var(--accent);
    color: #fff;
  }
  button.small.primary:hover:not(:disabled) {
    background: var(--accent-hover);
  }
  button.secondary.small {
    align-self: flex-start;
  }
  button.mini {
    padding: 3px 9px;
    font-size: 13px;
  }
  button.mini.danger {
    background: var(--danger-bg);
    color: var(--err-fg, #ff8a80);
  }
  button.link {
    background: none;
    padding: 0;
    color: inherit;
    text-decoration: underline;
    font-size: 14px;
  }
  button.link:hover {
    background: none;
    opacity: 0.8;
  }

  .source {
    background: var(--card-inset);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .source-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .gain-val {
    font-size: 14px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
    min-width: 38px;
    text-align: right;
  }
  .toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 15px;
    white-space: nowrap;
    cursor: pointer;
  }
  .toggle.sub {
    font-size: 14px;
    color: var(--text-dim);
    margin-top: 2px;
    white-space: normal;
  }
  .toggle.no-margin {
    margin-top: 0;
  }
  input[type='checkbox'],
  input[type='radio'] {
    accent-color: var(--accent);
    margin: 0;
    flex-shrink: 0;
  }
  .slider {
    width: 100%;
    margin: 0;
    accent-color: var(--accent);
    height: 18px;
  }
  .slider:disabled {
    opacity: 0.4;
  }

  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px 12px;
  }
  .grid label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 13px;
    color: var(--text-dim);
    letter-spacing: 0.3px;
  }
  .checkbox-cell {
    justify-content: flex-end;
  }
  select {
    width: 100%;
    box-sizing: border-box;
    background: var(--card-inset);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 8px;
    font-size: 14px;
    font-family: inherit;
  }
  select:disabled {
    opacity: 0.5;
  }
  select.full {
    margin-top: 2px;
  }

  input.text {
    box-sizing: border-box;
    width: 100%;
    background: var(--card-inset);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 8px;
    font-size: 14px;
    font-family: inherit;
  }
  input.text::placeholder {
    color: var(--text-faint);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 13px;
    color: var(--text-dim);
    letter-spacing: 0.3px;
  }
  .sub-title {
    font-size: 13px;
    color: var(--text-dim);
    letter-spacing: 0.3px;
  }
  .links {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 180px;
    overflow-y: auto;
  }
  .link-row {
    display: flex;
    align-items: center;
    gap: 7px;
    background: var(--card-inset);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 8px;
  }
  .link-name {
    flex: 1;
    font-size: 14px;
    color: var(--text);
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link-name:hover {
    text-decoration: underline;
  }
  .add-link {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .btn-row {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
  }
  .id-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .ok-dot,
  .warn-dot {
    font-size: 13px;
    flex-shrink: 0;
  }
  .ok-dot {
    color: var(--ok);
  }
  .warn-dot {
    color: var(--warn);
  }
  .ok-text {
    color: var(--ok);
  }
  .warn-text {
    color: var(--warn);
  }


  textarea.patterns {
    width: 100%;
    box-sizing: border-box;
    background: var(--card-inset);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 7px 9px;
    font-size: 14px;
    font-family: 'Consolas', monospace;
    line-height: 1.6;
    resize: vertical;
  }

  .chip {
    font-size: 13px;
    border-radius: 6px;
    padding: 4px 8px;
    width: fit-content;
    background: var(--warnb-bg);
    color: var(--warn);
  }
  .hint {
    font-size: 13px;
    color: var(--text-faint);
    line-height: 1.5;
  }
  .dim {
    color: var(--text-dim);
    font-size: 15px;
  }
  .spinner {
    width: 22px;
    height: 22px;
    border: 3px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  /* ---------- 右上角圖示按鈕 ---------- */
  .icon-btn {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: 50%;
    background: var(--card-inset);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-size: 16px;
    line-height: 1;
  }
  .icon-btn:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
    border-color: var(--capy);
  }

  /* ---------- ⓘ hover 補充說明 ---------- */
  .info {
    display: inline-grid;
    place-items: center;
    width: 15px;
    height: 15px;
    border-radius: 50%;
    background: var(--chev-bg);
    border: 1px solid var(--border);
    color: var(--text-faint);
    font-size: 12px;
    font-weight: 700;
    cursor: help;
    flex-shrink: 0;
    margin-left: 2px;
  }
  .info:hover {
    color: var(--text);
    border-color: var(--capy);
  }
  .sub-title .info {
    vertical-align: -2px;
  }

  /* ---------- 主題色票 ---------- */
  .themes {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
  }
  .theme-swatch {
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: 50%;
    border: 2px solid var(--border);
    display: grid;
    place-items: center;
    transition: border-color 0.12s ease, transform 0.12s ease;
  }
  .theme-swatch:hover {
    transform: scale(1.08);
    background: inherit;
  }
  .theme-swatch.active {
    border-color: var(--capy);
    box-shadow: 0 0 0 2px var(--card), 0 0 0 4px var(--capy);
  }
  .theme-dot {
    width: 14px;
    height: 14px;
    border-radius: 50%;
  }

  /* ---------- 字體大小 ---------- */
  .fs-row {
    display: flex;
    gap: 10px;
    align-items: flex-end;
  }
  .fs-btn {
    width: 40px;
    height: 40px;
    padding: 0;
    display: grid;
    place-items: center;
    border-radius: 10px;
    border: 2px solid var(--border);
    background: var(--card-inset);
    font-size: 15px;
    font-weight: 600;
  }
  .fs-btn.fs-l {
    font-size: 19px;
  }
  .fs-btn.fs-xl {
    font-size: 23px;
  }
  .fs-btn.active {
    border-color: var(--capy);
    color: var(--capy);
  }

  /* ---------- 水豚主題可愛化 ---------- */
  main[data-theme='capy'] {
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140' viewBox='0 0 140 140'%3E%3Cg fill='%23b08968' fill-opacity='0.10'%3E%3Cg transform='translate(34,34) rotate(-18)'%3E%3Cellipse cx='0' cy='9' rx='9' ry='7'/%3E%3Cellipse cx='-9' cy='-5' rx='4' ry='5.5'/%3E%3Cellipse cx='0' cy='-8' rx='4' ry='5.5'/%3E%3Cellipse cx='9' cy='-5' rx='4' ry='5.5'/%3E%3C/g%3E%3Cg transform='translate(104,100) rotate(14)'%3E%3Cellipse cx='0' cy='9' rx='9' ry='7'/%3E%3Cellipse cx='-9' cy='-5' rx='4' ry='5.5'/%3E%3Cellipse cx='0' cy='-8' rx='4' ry='5.5'/%3E%3Cellipse cx='9' cy='-5' rx='4' ry='5.5'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E");
    background-size: 140px 140px;
  }
  /* 右下角偷看的水豚（亂入擔當） */
  main[data-theme='capy']::after {
    content: '';
    position: fixed;
    right: 10px;
    bottom: -16px;
    width: 54px;
    height: 54px;
    background: url('/icon/capy-head.png') center / contain no-repeat;
    transform: rotate(-8deg);
    pointer-events: none;
    z-index: 50;
    animation: capy-peek 3.2s ease-in-out infinite;
  }
  @keyframes capy-peek {
    0%,
    100% {
      transform: rotate(-8deg) translateY(0);
    }
    50% {
      transform: rotate(-5deg) translateY(-6px);
    }
  }
  /* 滑桿：水豚頭當把手，拖音量＝拖著水豚走 */
  main[data-theme='capy'] .slider {
    appearance: none;
    -webkit-appearance: none;
    height: 24px;
    background: transparent;
  }
  main[data-theme='capy'] .slider::-webkit-slider-runnable-track {
    height: 6px;
    border-radius: 3px;
    background: #ead9c0;
  }
  main[data-theme='capy'] .slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    width: 24px;
    height: 24px;
    margin-top: -9px;
    background: url('/icon/capy-head.png') center / contain no-repeat;
    border: none;
    cursor: grab;
  }
  main[data-theme='capy'] .slider::-webkit-slider-thumb:active {
    cursor: grabbing;
  }
  main[data-theme='capy'] .slider:disabled::-webkit-slider-thumb {
    filter: grayscale(0.7) opacity(0.6);
  }
  /* 轉圈圈 → 搖頭晃腦的水豚 */
  main[data-theme='capy'] .spinner {
    border: none;
    border-radius: 0;
    width: 30px;
    height: 30px;
    background: url('/icon/capy-head.png') center / contain no-repeat;
    animation: capy-wiggle 0.9s ease-in-out infinite;
  }
  @keyframes capy-wiggle {
    0%,
    100% {
      transform: rotate(-12deg);
    }
    50% {
      transform: rotate(12deg);
    }
  }
  /* 存檔成功：水豚慶祝 */
  main[data-theme='capy'] .banner.success::before {
    content: '🦫 ';
  }
  /* 倒數的小夥伴 */
  main[data-theme='capy'] .count::after {
    content: ' 🦫';
    font-size: 0.55em;
  }
  /* 連結清單捲軸也走焦糖色 */
  main[data-theme='capy'] .links::-webkit-scrollbar {
    width: 6px;
  }
  main[data-theme='capy'] .links::-webkit-scrollbar-thumb {
    background: var(--capy);
    border-radius: 8px;
  }
  /* 進度條鋪上小爪印 */
  main[data-theme='capy'] .progress {
    height: 8px;
    border-radius: 4px;
  }
  main[data-theme='capy'] .progress-fill {
    background-color: var(--capy);
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140' viewBox='0 0 140 140'%3E%3Cg fill='%23fffaf1' fill-opacity='0.35'%3E%3Cg transform='translate(34,34) rotate(-18)'%3E%3Cellipse cx='0' cy='9' rx='9' ry='7'/%3E%3Cellipse cx='-9' cy='-5' rx='4' ry='5.5'/%3E%3Cellipse cx='0' cy='-8' rx='4' ry='5.5'/%3E%3Cellipse cx='9' cy='-5' rx='4' ry='5.5'/%3E%3C/g%3E%3Cg transform='translate(104,100) rotate(14)'%3E%3Cellipse cx='0' cy='9' rx='9' ry='7'/%3E%3Cellipse cx='-9' cy='-5' rx='4' ry='5.5'/%3E%3Cellipse cx='0' cy='-8' rx='4' ry='5.5'/%3E%3Cellipse cx='9' cy='-5' rx='4' ry='5.5'/%3E%3C/g%3E%3C/g%3E%3C/svg%3E");
    background-size: 46px 46px;
  }

  main[data-theme='capy'] .card {
    border-color: #ead9c0;
    box-shadow: 0 2px 10px rgba(140, 100, 60, 0.1);
  }
  main[data-theme='capy'] h2::before {
    content: '🐾 ';
    font-size: 0.95em;
  }
  main[data-theme='capy'] button.record,
  main[data-theme='capy'] button.stop,
  main[data-theme='capy'] button.secondary,
  main[data-theme='capy'] button.small {
    border-radius: 999px;
  }
  main[data-theme='capy'] .badge {
    border-radius: 999px;
  }
  main[data-theme='capy'] .source,
  main[data-theme='capy'] .link-row,
  main[data-theme='capy'] input.text,
  main[data-theme='capy'] select,
  main[data-theme='capy'] textarea.patterns {
    border-radius: 12px;
  }
  main[data-theme='capy'] .progress-fill {
    background: var(--capy);
  }
  main[data-theme='capy'] .spinner {
    border-top-color: var(--capy);
  }
  main[data-theme='capy'] .count {
    color: var(--capy);
  }
  main[data-theme='capy'] .info {
    border-radius: 999px;
    background: #f2e3cb;
  }

  /* ---------- 目的地一行摘要＋狀態燈（C-1）／首次設定精靈（C-2） ---------- */
  .dest-row {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    margin-top: 8px;
    padding: 6px 8px;
    background: var(--card-inset);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-dim);
    font-size: 12px;
    text-align: left;
  }
  .dest-row:hover {
    background: var(--hover);
    color: var(--text);
  }
  .dest-dot {
    font-size: 10px;
    line-height: 1;
  }
  .dest-dot.ok {
    color: var(--ok);
  }
  .dest-dot.warn {
    color: var(--warn);
  }
  .dest-dot.off {
    color: var(--text-faint);
  }
  .dest-text {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dest-pending {
    margin-top: 4px;
    font-size: 11px;
    color: var(--warn);
  }
  .wiz-dests {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  /* ---------- 設定區「錄影存到哪」三選一 segmented control ---------- */
  .seg-row {
    display: flex;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow: hidden;
  }
  .seg-btn {
    flex: 1;
    padding: 7px 4px;
    border-radius: 0;
    border-right: 1px solid var(--border);
    background: var(--card-inset);
    color: var(--text-dim);
    font-size: 12px;
  }
  .seg-btn:last-child {
    border-right: none;
  }
  .seg-btn:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }
  .seg-btn.active {
    background: var(--btn);
    color: var(--text);
    font-weight: 600;
  }
  /* Google 連線狀態行：狀態燈＋帳號（未連線時為原地連結按鈕／Client ID 輸入） */
  .conn-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .conn-row .text {
    flex: 1;
    min-width: 0;
  }
  .conn-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
  }
  main[data-theme='capy'] .dest-row {
    border-radius: 999px;
  }
</style>
