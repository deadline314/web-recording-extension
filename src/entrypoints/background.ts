/**
 * Background service worker：會話協調者。
 * - 唯一狀態真相（SessionStateMachine）+ storage.session 快照（SW 回收後可恢復）
 * - offscreen 生命週期管理、心跳監測（連 3 次無 pong 判定死亡）
 * - 倒數、匯出、孤兒檔、快捷鍵、badge
 * 不碰 MediaStream —— 重活全部在 offscreen。
 */
import { defineBackground } from '#imports';
import { SessionStateMachine } from '@/core/session/SessionStateMachine';
import type {
  MeetingMeta,
  OrphanFile,
  RecordingConfig,
  RecordingResult,
  RecordingStats,
  SessionSnapshot,
  SessionState,
} from '@/core/session/types';
import { DRIVE_CLIENT_ID_SECRET, DriveAuth } from '@/core/auth/DriveAuth';
import { fileExtensionFor } from '@/core/recording/codec';
import { DriveClient } from '@/core/storage/drive/DriveClient';
import { deleteRecordingFile, getRecordingFile, listRecordingFiles } from '@/core/storage/opfsUtil';
import type { Exporter } from '@/core/storage/exporters/Exporter';
import { LocalDownloadExporter } from '@/core/storage/exporters/LocalDownload';
import { broadcast, handleMessages, send } from '@/messaging/bus';
import { AppError, serializeError, type SerializedError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import { setLocale, t } from '@/shared/i18n';
import { clearSecret, loadSecret, saveSecret } from '@/shared/secrets';
import { loadSettings } from '@/shared/settings';

const log = createLogger('bg');

const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_TIMEOUT_MS = 2_000;
const HEARTBEAT_MAX_MISSES = 3;
const SNAPSHOT_KEY = 'session-snapshot';

interface ActiveRecording {
  fileName: string;
  tabId: number;
  tabTitle: string;
  config: RecordingConfig;
  meta: MeetingMeta | null;
  startedAt: number;
}

export default defineBackground(() => {
  const sm = new SessionStateMachine();

  /** Exporter registry：新增儲存目的地只要在這裡註冊 */
  const exporters: Record<string, Exporter> = {
    local: new LocalDownloadExporter(),
  };

  let current: ActiveRecording | null = null;
  let lastStats: RecordingStats | null = null;
  let lastError: SerializedError | null = null;
  let lastResult: RecordingResult | null = null;
  let countdownRemaining: number | null = null;
  let uploadProgress: number | null = null;
  let countdownTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatMisses = 0;

  // ---------- 快照（SW 回收恢復） ----------

  sm.onChange((state) => {
    void chrome.storage.session
      .set({ [SNAPSHOT_KEY]: { state, current } })
      .catch(() => {});
    updateBadge(state);
    pushUpdate();
  });

  async function recoverFromSnapshot(): Promise<void> {
    try {
      const res = await chrome.storage.session.get(SNAPSHOT_KEY);
      const snap = res[SNAPSHOT_KEY] as { state: SessionState; current: ActiveRecording | null } | undefined;
      if (!snap) return;
      if (snap.state === 'recording' || snap.state === 'paused' || snap.state === 'stopping') {
        const alive = await pingOffscreen();
        if (alive) {
          log.info('SW woke up — offscreen still alive, restoring state', snap.state);
          sm.restore(snap.state);
          current = snap.current;
          startHeartbeat();
          updateBadge(snap.state);
        } else {
          log.warn('SW woke up — offscreen dead, recording becomes orphan');
          await chrome.storage.session.remove(SNAPSHOT_KEY).catch(() => {});
          await closeOffscreen();
        }
      }
    } catch (e) {
      log.warn('snapshot recovery failed', e);
    }
  }

  // ---------- offscreen 生命週期 ----------

  async function hasOffscreen(): Promise<boolean> {
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      });
      return contexts.length > 0;
    } catch {
      return false;
    }
  }

  async function ensureOffscreen(): Promise<void> {
    if (await hasOffscreen()) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.USER_MEDIA],
      justification: '在背景錄製分頁影音並串流寫入暫存檔',
    });
    log.info('offscreen created');
  }

  async function closeOffscreen(): Promise<void> {
    try {
      if (await hasOffscreen()) await chrome.offscreen.closeDocument();
    } catch (e) {
      log.warn('closeOffscreen failed', e);
    }
  }

  async function pingOffscreen(): Promise<boolean> {
    try {
      const res = await send('offscreen', 'rec/ping', undefined, HEARTBEAT_TIMEOUT_MS);
      return res === 'pong';
    } catch {
      return false;
    }
  }

  // ---------- 心跳 ----------

  function startHeartbeat(): void {
    stopHeartbeat();
    heartbeatMisses = 0;
    heartbeatTimer = setInterval(async () => {
      const ok = await pingOffscreen();
      if (ok) {
        heartbeatMisses = 0;
        return;
      }
      heartbeatMisses++;
      log.warn(`heartbeat miss ${heartbeatMisses}/${HEARTBEAT_MAX_MISSES}`);
      if (heartbeatMisses >= HEARTBEAT_MAX_MISSES) {
        stopHeartbeat();
        await onOffscreenDead();
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  async function onOffscreenDead(): Promise<void> {
    log.error('offscreen declared dead');
    lastError = { code: 'OFFSCREEN_DEAD', message: 'recording process unresponsive' };
    await closeOffscreen();
    current = null;
    sm.tryTransition('error');
  }

  // ---------- badge ----------

  /** 錄製中 badge 顯示已錄時間（不開 popup 也看得到錄了多久） */
  function elapsedBadgeText(ms: number): string {
    const m = Math.floor(ms / 60_000);
    if (m <= 0) return 'REC';
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
  }

  function updateBadge(state: SessionState): void {
    const map: Partial<Record<SessionState, { text: string; color: string }>> = {
      recording: { text: 'REC', color: '#e53935' },
      paused: { text: 'II', color: '#fb8c00' },
      saving: { text: '...', color: '#1e88e5' },
      error: { text: '!', color: '#e53935' },
    };
    const badge = map[state] ?? { text: '', color: '#000000' };
    void chrome.action.setBadgeText({ text: badge.text }).catch(() => {});
    void chrome.action.setBadgeBackgroundColor({ color: badge.color }).catch(() => {});
  }

  // ---------- 快照查詢 / 廣播 ----------

  function snapshot(): SessionSnapshot {
    return {
      state: sm.state,
      stats: lastStats,
      countdownRemaining,
      recordingTab: current ? { id: current.tabId, title: current.tabTitle } : null,
      lastError,
      lastResult,
      uploadProgress,
    };
  }

  function pushUpdate(): void {
    broadcast('popup', 'session/update', snapshot());
  }

  // ---------- 主要流程 ----------

  function makeFileName(tabTitle: string, ext: string, baseOverride: string | null): string {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const sanitize = (s: string) =>
      s
        .replace(/[\\/:*?"<>|]/g, '')
        .trim()
        .slice(0, 80);
    const base = sanitize(baseOverride ?? '') || sanitize(tabTitle).slice(0, 40) || 'recording';
    return `${base}-${stamp}.${ext}`;
  }

  async function startSession(payload: {
    streamId: string;
    tabId: number;
    tabTitle: string;
    config: RecordingConfig;
    meta: MeetingMeta | null;
    fileBaseName: string | null;
  }): Promise<void> {
    sm.transition(payload.config.countdownSec > 0 ? 'countdown' : 'recording'); // guard：非 idle/error 直接 throw
    lastError = null;
    lastResult = null;
    lastStats = null;
    current = {
      fileName: makeFileName(payload.tabTitle, fileExtensionFor(payload.config.mimeType), payload.fileBaseName),
      tabId: payload.tabId,
      tabTitle: payload.tabTitle,
      config: payload.config,
      meta: payload.meta,
      startedAt: Date.now(),
    };

    // 倒數期間先把 offscreen 暖起來，遮蔽啟動延遲
    const offscreenReady = ensureOffscreen();

    if (payload.config.countdownSec > 0) {
      await runCountdown(payload.config.countdownSec);
      if (sm.state !== 'countdown') return; // 已被取消
    }

    try {
      await offscreenReady;
      const { degraded } = await send(
        'offscreen',
        'rec/start',
        { streamId: payload.streamId, config: payload.config, fileName: current.fileName },
        15_000,
      );
      if (sm.state === 'countdown') sm.transition('recording');
      if (degraded.length > 0) {
        lastStats = { bytesWritten: 0, durationMs: 0, degraded };
        pushUpdate();
      }
      startHeartbeat();
    } catch (e) {
      log.error('rec/start failed', e);
      lastError = serializeError(e);
      current = null;
      await closeOffscreen();
      sm.tryTransition('error');
      throw e;
    }
  }

  function runCountdown(seconds: number): Promise<void> {
    countdownRemaining = seconds;
    pushUpdate();
    return new Promise((resolve) => {
      countdownTimer = setInterval(() => {
        if (sm.state !== 'countdown') {
          // 被取消
          if (countdownTimer) clearInterval(countdownTimer);
          countdownTimer = null;
          countdownRemaining = null;
          resolve();
          return;
        }
        countdownRemaining = (countdownRemaining ?? 1) - 1;
        if (countdownRemaining <= 0) {
          if (countdownTimer) clearInterval(countdownTimer);
          countdownTimer = null;
          countdownRemaining = null;
          resolve();
        }
        pushUpdate();
      }, 1000);
    });
  }

  async function stopSession(): Promise<void> {
    sm.transition('stopping');
    try {
      await send('offscreen', 'rec/stop', { reason: null }, 30_000);
      // 後續由 rec/finalized 接手
    } catch (e) {
      log.error('rec/stop failed', e);
      lastError = serializeError(e);
      sm.tryTransition('error');
    }
  }

  /** 路徑片段消毒（保留 CJK，去除非法字元與路徑分隔） */
  function sanitizeSegment(s: string): string {
    return s.replace(/[\\/:*?"<>|.]/g, '').trim().slice(0, 50);
  }

  /** finalized（正常停止或自動停止）→ 匯出（含可選歸檔）→ 清理 */
  async function onFinalized(payload: { blobUrl: string; result: RecordingResult }): Promise<void> {
    stopHeartbeat();
    if (!sm.tryTransition('saving')) {
      log.warn(`unexpected finalized in state ${sm.state}`);
      return;
    }
    const config = current?.config;
    const meta = current?.meta ?? null;
    const startedAt = current?.startedAt ?? Date.now();
    const tabTitle = current?.tabTitle ?? '';
    const exporter = exporters[config?.destination ?? 'local'] ?? exporters['local']!;

    // 可選歸檔：Downloads/<subfolder>/<project>/ 路徑前綴
    const { archive } = await loadSettings();
    let pathPrefix = '';
    if (archive.enabled) {
      const folder = sanitizeSegment(archive.subfolder) || 'Capyture';
      const project = sanitizeSegment(meta?.project ?? '');
      pathPrefix = `${folder}/${project ? `${project}/` : ''}`;
    }

    try {
      await exporter.export(
        {
          blobUrl: payload.blobUrl,
          fileName: pathPrefix + payload.result.fileName,
          sizeBytes: payload.result.sizeBytes,
        },
        { askWhereToSave: config?.askWhereToSave ?? false },
      );

      // sidecar 內容（本機與 Drive 共用）
      const sidecarBase = payload.result.fileName.replace(/\.[^.]+$/, '');
      const sidecarJson = JSON.stringify(
        {
          schema: 'tab-recorder/meeting-meta@1',
          fileName: payload.result.fileName,
          meetingId: meta?.meetingId ?? '',
          project: meta?.project ?? '',
          tags: meta?.tags ?? [],
          tabTitle,
          startedAt: new Date(startedAt).toISOString(),
          endedAt: new Date().toISOString(),
          durationMs: payload.result.durationMs,
          sizeBytes: payload.result.sizeBytes,
          autoStopReason: payload.result.autoStopReason,
          driveFolder: archive.activeDriveLink,
        },
        null,
        2,
      );

      // 可選 sidecar：.meta.json（給 AI Desktop / 自動化以「單場會議」為單位分析）
      if (archive.enabled && archive.writeSidecar) {
        try {
          await chrome.downloads.download({
            url: `data:application/json;charset=utf-8,${encodeURIComponent(sidecarJson)}`,
            filename: `${pathPrefix}${sidecarBase}.meta.json`,
            saveAs: false,
          });
        } catch (e) {
          log.warn('sidecar write failed (recording is safe)', e);
        }
      }

      // 可選：OAuth 直傳 Google Drive（失敗不影響本機檔案）
      let driveLink: string | null = null;
      if (archive.enabled && archive.uploadToDrive && archive.driveAuthEnabled) {
        try {
          uploadProgress = 0;
          pushUpdate();
          const drive = new DriveClient();
          const folderId = await drive.ensureFolderPath([
            sanitizeSegment(archive.subfolder) || 'Capyture',
            sanitizeSegment(meta?.project ?? ''),
          ]);
          const file = await getRecordingFile(payload.result.fileName);
          const uploaded = await drive.uploadResumable({
            file,
            name: payload.result.fileName,
            parentId: folderId,
            mimeType: config?.mimeType || 'video/webm',
            onProgress: (p) => {
              uploadProgress = p;
              pushUpdate();
            },
          });
          driveLink = uploaded.webViewLink;
          if (archive.writeSidecar) {
            await drive.uploadSmallJson(`${sidecarBase}.meta.json`, sidecarJson, folderId);
          }
        } catch (e) {
          // 影片已在本機，上傳失敗只提示、不進 error 狀態
          log.error('drive upload failed (local copy is safe)', e);
          lastError = serializeError(e);
        } finally {
          uploadProgress = null;
        }
      }

      // 可選：存檔後開啟所選 Drive 資料夾，直接拖放上傳
      if (archive.enabled && archive.openDriveAfterSave && archive.activeDriveLink) {
        void chrome.tabs.create({ url: archive.activeDriveLink }).catch(() => {});
      }
      // 匯出成功才刪暫存
      await send('offscreen', 'rec/cleanup', {
        blobUrl: payload.blobUrl,
        fileName: payload.result.fileName,
      }).catch((e) => log.warn('cleanup failed', e));
      lastResult = { ...payload.result, driveLink };
      if (payload.result.autoStopReason) {
        lastError = {
          code: payload.result.autoStopReason as SerializedError['code'],
          message: `已自動停止（${payload.result.autoStopReason}），檔案已儲存`,
        };
      }
      current = null;
      await closeOffscreen();
      sm.transition('idle');
    } catch (e) {
      // 匯出失敗：OPFS 原檔保留 → 孤兒救援可重試
      log.error('export failed', e);
      lastError = serializeError(e);
      current = null;
      await closeOffscreen();
      sm.tryTransition('error');
    }
  }

  async function onFatal(payload: { error: SerializedError; salvaged: boolean }): Promise<void> {
    stopHeartbeat();
    log.error('offscreen fatal:', payload.error, 'salvaged:', payload.salvaged);
    lastError = payload.error;
    current = null;
    await closeOffscreen();
    sm.tryTransition('error');
  }

  // ---------- 孤兒檔 ----------

  async function listOrphans(): Promise<OrphanFile[]> {
    return listRecordingFiles(current?.fileName ?? null);
  }

  async function exportOrphan(name: string): Promise<void> {
    const sessionActive = sm.state === 'recording' || sm.state === 'paused';
    await ensureOffscreen();
    try {
      const { blobUrl } = await send('offscreen', 'orphan/makeUrl', { name }, 15_000);
      await exporters['local']!.export({ blobUrl, fileName: name, sizeBytes: 0 }, { askWhereToSave: true });
      await deleteRecordingFile(name);
    } finally {
      if (!sessionActive) await closeOffscreen();
    }
  }

  // ---------- 訊息接線 ----------

  handleMessages('background', {
    'session/start': (payload) => startSession(payload),
    'session/stop': () => stopSession(),
    'session/pause': async () => {
      sm.transition('paused');
      await send('offscreen', 'rec/pause', undefined);
    },
    'session/resume': async () => {
      sm.transition('recording');
      await send('offscreen', 'rec/resume', undefined);
    },
    'session/cancelCountdown': async () => {
      if (sm.state !== 'countdown') return;
      sm.transition('idle');
      current = null;
      await closeOffscreen();
    },
    'session/getState': () => snapshot(),
    'session/ackError': () => {
      lastError = null;
      sm.tryTransition('idle');
    },
    'rec/finalized': (payload) => onFinalized(payload),
    'rec/fatal': (payload) => onFatal(payload),
    'rec/stats': (stats) => {
      lastStats = stats;
      if (sm.state === 'recording') {
        void chrome.action.setBadgeText({ text: elapsedBadgeText(stats.durationMs) }).catch(() => {});
      }
      pushUpdate();
    },
    'preview/startTab': async ({ streamId }) => {
      // 錄製相關狀態下不開預覽（錄製本身就有 levels）
      if (sm.state !== 'idle' && sm.state !== 'error') return;
      await ensureOffscreen();
      await send('offscreen', 'preview/startTab', { streamId });
    },
    'preview/stop': async () => {
      if (await hasOffscreen()) {
        await send('offscreen', 'preview/stop', undefined).catch(() => {});
      }
    },
    'drive/connect': async () => {
      const auth = new DriveAuth();
      await auth.getToken(true); // 互動式：可能跳 Google 同意畫面
      return { email: await auth.getEmail() };
    },
    'drive/status': async () => {
      const { archive } = await loadSettings();
      const auth = new DriveAuth();
      const customId = await loadSecret(DRIVE_CLIENT_ID_SECRET);
      const base = {
        hasCustomId: customId != null,
        customTail: customId ? customId.slice(0, 6) : null, // 只回前 6 碼，足以辨識、不足以外洩
      };
      const mode = await auth.mode();
      // 總開關關閉 = 未設定：UI 直接隱藏相關功能
      if (!archive.driveAuthEnabled || mode === 'none') {
        return { configured: false, connected: false, email: null, ...base };
      }
      try {
        await auth.getToken(false);
        return { configured: true, connected: true, email: await auth.getEmail(), ...base };
      } catch {
        return { configured: true, connected: false, email: null, ...base };
      }
    },
    'drive/setClientId': async ({ clientId }) => {
      if (clientId === null || clientId.trim() === '') {
        await clearSecret(DRIVE_CLIENT_ID_SECRET);
      } else {
        await saveSecret(DRIVE_CLIENT_ID_SECRET, clientId.trim());
      }
      // 換 ID 後舊 token 必然失效：清除快取
      await chrome.storage.session.remove('drive-webauth-token').catch(() => {});
    },
    'orphan/list': () => listOrphans(),
    'orphan/export': ({ name }) => exportOrphan(name),
    'orphan/delete': ({ name }) => deleteRecordingFile(name),
  });

  // ---------- 會議頁面錄影提醒 ----------

  const MEETING_NOTIF_PREFIX = 'meeting-';
  /** tabId → 已提醒的 pattern（同一會議只提醒一次，離開後重置） */
  const promptedTabs = new Map<number, string>();

  async function maybePromptMeeting(tabId: number, url: string, title?: string): Promise<void> {
    try {
      if (sm.state !== 'idle') return; // 錄製中不打擾
      const { meetingPrompt, ui } = await loadSettings();
      setLocale(ui.language); // 通知文字跟隨使用者選的語言
      if (!meetingPrompt.enabled || meetingPrompt.patterns.length === 0) return;
      const matched = meetingPrompt.patterns.find((p) => p && url.includes(p));
      if (!matched) {
        promptedTabs.delete(tabId); // 離開會議頁 → 下次進入可再提醒
        return;
      }
      if (promptedTabs.get(tabId) === matched) return;
      promptedTabs.set(tabId, matched);
      await chrome.notifications.create(`${MEETING_NOTIF_PREFIX}${tabId}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('/icon/128.png'),
        title: t('notifTitle'),
        message: t('notifMsg', title ?? url),
        priority: 2,
      });
    } catch (e) {
      log.warn('meeting prompt failed', e);
    }
  }

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' || !tab.url) return;
    void maybePromptMeeting(tabId, tab.url, tab.title);
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    promptedTabs.delete(tabId);
  });

  chrome.notifications?.onClicked.addListener((notifId) => {
    if (!notifId.startsWith(MEETING_NOTIF_PREFIX)) return;
    const tabId = Number(notifId.slice(MEETING_NOTIF_PREFIX.length));
    void (async () => {
      try {
        await chrome.notifications.clear(notifId);
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (tab?.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
        // Chrome 較新版本支援由通知手勢開啟 popup；不支援就讓使用者點工具列圖示
        await (chrome.action as unknown as { openPopup?: () => Promise<void> }).openPopup?.();
      } catch {
        /* openPopup 不可用等情況：使用者點工具列圖示即可 */
      }
    })();
  });

  // ---------- 快捷鍵 ----------

  chrome.commands?.onCommand.addListener((command) => {
    void (async () => {
      try {
        if (command === 'stop-recording' && (sm.state === 'recording' || sm.state === 'paused')) {
          await stopSession();
        } else if (command === 'pause-resume') {
          if (sm.state === 'recording') {
            sm.transition('paused');
            await send('offscreen', 'rec/pause', undefined);
          } else if (sm.state === 'paused') {
            sm.transition('recording');
            await send('offscreen', 'rec/resume', undefined);
          }
        }
      } catch (e) {
        log.warn(`command ${command} failed`, e);
      }
    })();
  });

  void recoverFromSnapshot();

  // 主題圖示：水豚主題用可愛版（setIcon 不跨瀏覽器重啟，啟動時補套用）
  void loadSettings()
    .then(({ ui }) => {
      if (ui.theme === 'capy') {
        return chrome.action.setIcon({
          path: {
            16: '/icon/capy-16.png',
            32: '/icon/capy-32.png',
            48: '/icon/capy-48.png',
            128: '/icon/capy-128.png',
          },
        });
      }
    })
    .catch(() => {});

  log.info('background ready');
});
