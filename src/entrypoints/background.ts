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
import {
  DRIVE_CLIENT_ID_SECRET,
  DRIVE_CLIENT_SECRET_SECRET,
  DriveAuth,
  hasDriveRefreshToken,
  resetDriveWebAuth,
} from '@/core/auth/DriveAuth';
import { baseMimeType, fileExtensionFor } from '@/core/recording/codec';
import { DriveClient } from '@/core/storage/drive/DriveClient';
import { LIST_SHARED_DRIVES, LIST_SHARED_WITH_ME } from '@/core/storage/drive/driveEntries';
import { drainIngestQueue, enqueueIngest, pendingIngestCount } from '@/core/storage/ingestQueue';
import { drainUploadQueue, enqueueUpload, pendingUploadCount, pendingUploadFileNames } from '@/core/storage/uploadQueue';
import { deleteRecordingFile, getRecordingFile, listRecordingFiles } from '@/core/storage/opfsUtil';
import type { Exporter } from '@/core/storage/exporters/Exporter';
import { LocalDownloadExporter } from '@/core/storage/exporters/LocalDownload';
import { broadcast, handleMessages, send } from '@/messaging/bus';
import type { ConnectionStatus, QueueStatus } from '@/messaging/protocol';
import { AppError, serializeError, type ErrCode, type SerializedError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import { setLocale, t } from '@/shared/i18n';
import { REMINDER_KEY, type PendingReminder } from '@/shared/meetingReminder';
import { addRecent } from '@/shared/recent';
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
  /** 錄影開始時分頁的 URL——會議結束偵測用（離開會議頁 → 自動停止） */
  startUrl: string | null;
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
    const badge = map[state];
    if (!badge) {
      // idle：交給警示 badge（token 過期／有待補上傳才亮黃點，否則清空）
      void chrome.action.setBadgeText({ text: '' }).catch(() => {});
      void applyAlertBadge();
      return;
    }
    void chrome.action.setBadgeText({ text: badge.text }).catch(() => {});
    void chrome.action.setBadgeBackgroundColor({ color: badge.color }).catch(() => {});
  }

  /** C-5：需要人工介入才亮的黃色警示 badge——token 過期（且有啟用上傳）、
   *  佇列有待補上傳，或有尚未按「知道了」的訊息（例如靜音／分頁關閉自動停止）。
   *  只在 idle 顯示，錄影中／錯誤的 badge 優先。 */
  async function applyAlertBadge(): Promise<void> {
    if (sm.state !== 'idle') return;
    try {
      const [{ archive }, pending] = await Promise.all([loadSettings(), pendingUploadCount()]);
      const uploadOn = archive.enabled && archive.uploadToDrive && archive.driveAuthEnabled;
      // popup 關著時 badge 是唯一的視覺訊號：自動停止的通知不能只活在 popup 裡
      const attention =
        lastError !== null || pending > 0 || (uploadOn && connectionState.drive === 'expired');
      void chrome.action.setBadgeText({ text: attention ? '!' : '' }).catch(() => {});
      if (attention) void chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' }).catch(() => {});
    } catch {
      /* badge 純提示，失敗無妨 */
    }
  }

  // ---------- 連線狀態常駐化（DESIGN.md §3.2；C-4） ----------
  // background 是唯一負責「實際檢查」的人；popup 只讀快取（毫秒級、無 spinner）。
  // 事件驅動更新：SW 啟動、錄影開始（pre-flight）、上傳前後、drain 前後；
  // 另有 15 分鐘 alarm 兜底。快取存 chrome.storage.session，SW 回收後可還原。

  const CONN_STATE_KEY = 'connection-state';
  let connectionState: ConnectionStatus = { drive: 'off', aiDesktop: 'off', checkedAt: 0 };

  /** SW 回收後從 session storage 還原快取（避免 popup 讀到全 off 的假狀態） */
  async function restoreConnectionState(): Promise<void> {
    try {
      const res = await chrome.storage.session.get(CONN_STATE_KEY);
      const st = res[CONN_STATE_KEY] as ConnectionStatus | undefined;
      if (st && typeof st.checkedAt === 'number') connectionState = st;
    } catch {
      /* 讀不到就維持預設，等下一次 refresh */
    }
  }

  async function persistConnectionState(): Promise<void> {
    await chrome.storage.session.set({ [CONN_STATE_KEY]: connectionState }).catch(() => {});
  }

  async function queueStatus(): Promise<QueueStatus> {
    return {
      pendingUploads: await pendingUploadCount(),
      pendingIngests: await pendingIngestCount(),
    };
  }

  /** 狀態／佇列變化推播（popup 關著時靜默丟棄）＋ badge 重算 */
  async function broadcastStatus(): Promise<void> {
    try {
      broadcast('popup', 'status/update', { connection: connectionState, queue: await queueStatus() });
    } catch {
      /* fire-and-forget */
    }
    void applyAlertBadge();
  }

  /** 事件驅動刷新連線狀態快取。fail-soft：永不 throw、不阻塞呼叫端主流程。 */
  async function refreshConnectionState(reason: string): Promise<void> {
    try {
      const { archive } = await loadSettings();
      const next: ConnectionStatus = { drive: 'off', aiDesktop: 'off', checkedAt: Date.now() };
      // Drive：只要設定過 client ID（mode !== 'none'）就檢查——連線狀態要能在
      // 「還沒把 Drive 選為儲存位置」時就正確顯示，否則設定頁的狀態燈永遠是灰的。
      // getToken(false) 靜默成敗 = ok / expired
      const auth = new DriveAuth();
      if ((await auth.mode()) !== 'none') {
        try {
          await auth.getToken(false);
          next.drive = 'ok';
        } catch {
          next.drive = 'expired';
        }
      }
      // AI Desktop：設定有啟用才 probeHealth（內建 10s timeout）
      const ai = archive.aiDesktop;
      if (ai?.enabled && ai.baseUrl) {
        try {
          const { probeHealth } = await import('@/core/storage/aiDesktop');
          next.aiDesktop = (await probeHealth(ai.baseUrl)).ok ? 'ok' : 'down';
        } catch {
          next.aiDesktop = 'down';
        }
      }
      if (next.drive !== connectionState.drive || next.aiDesktop !== connectionState.aiDesktop) {
        log.info(`connection state → drive=${next.drive} ai=${next.aiDesktop} (${reason})`);
      }
      connectionState = next;
      await persistConnectionState();
      // 佇列水位也可能同時變動（drain 前後）——一律推播讓 popup 拿最新快照
      await broadcastStatus();
    } catch (e) {
      log.warn('refreshConnectionState failed (fail-soft)', e);
    }
  }

  /** C-6 錄影前 pre-flight（DESIGN.md §3.3）：借使用者手勢靜默驗證 Drive
   *  token；失敗只更新快取＋推播（popup 顯示一鍵重連），**絕不阻止錄影**。 */
  async function preflightDriveToken(): Promise<void> {
    try {
      const { archive } = await loadSettings();
      if (!(archive.enabled && archive.uploadToDrive && archive.driveAuthEnabled)) return;
      let drive: ConnectionStatus['drive'];
      try {
        await new DriveAuth().getToken(false);
        drive = 'ok';
      } catch {
        drive = 'expired';
      }
      if (drive !== connectionState.drive) {
        connectionState = { ...connectionState, drive, checkedAt: Date.now() };
        await persistConnectionState();
      }
      await broadcastStatus();
    } catch (e) {
      log.warn('pre-flight check failed (recording unaffected)', e);
    }
  }

  /** C-3 補上傳統一入口：SW 啟動／alarm／popup 開啟／重新連線成功後呼叫。
   *  同時只跑一輪（冪等）；結束後刷新狀態快取＋推播（drain 前後）。 */
  let drainingUploads = false;
  async function drainUploads(interactive = false, reason = ''): Promise<void> {
    if (drainingUploads) return; // 避免 alarm 與 popup 同時觸發重複上傳
    drainingUploads = true;
    let hadPending = false;
    try {
      const before = await pendingUploadCount();
      hadPending = before > 0;
      if (hadPending) {
        const left = await drainUploadQueue(interactive);
        log.info(`upload drain (${reason}): ${before} → ${left} pending`);
      }
    } catch (e) {
      log.warn('drainUploads failed (fail-soft)', e);
    } finally {
      drainingUploads = false;
    }
    // 佇列有動作才全量刷新（含 probeHealth）；否則只重算 badge
    if (hadPending) void refreshConnectionState(`drain:${reason}`);
    else void applyAlertBadge();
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
    /** 純麥克風模式不需要分頁擷取，為 null */
    streamId: string | null;
    tabId: number;
    tabTitle: string;
    config: RecordingConfig;
    meta: MeetingMeta | null;
    fileBaseName: string | null;
  }): Promise<void> {
    // C-6 錄影前 pre-flight：目的地含 Drive → 背景靜默驗證 token。
    // 不 await、不阻塞主流程；失敗也絕不阻止錄影開始（popup 只收到提示）。
    void preflightDriveToken();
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
      startUrl: null,
    };
    // 非同步補上分頁 URL（會議結束偵測的基準；失敗無妨，偵測自動停用）
    void chrome.tabs.get(payload.tabId)
      .then((tab) => { if (current && current.tabId === payload.tabId) current.startUrl = tab.url ?? null; })
      .catch(() => {});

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

  /** @param autoStopReason 非 null＝不是使用者按的停止，會在 popup 留下說明橫幅 */
  async function stopSession(autoStopReason: ErrCode | null = null): Promise<void> {
    sm.transition('stopping');
    try {
      await send('offscreen', 'rec/stop', { reason: autoStopReason }, 30_000);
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
      const folder = sanitizeSegment(archive.subfolder) || 'BSOS Record';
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
      let aiMeta: { queued: boolean; matchedTitle: string | null; tags: string[] } | null = null;
      let uploadQueued = false;
      if (archive.enabled && archive.uploadToDrive && archive.driveAuthEnabled) {
        try {
          uploadProgress = 0;
          pushUpdate();
          const drive = new DriveClient();
          // AI Desktop 模式：直傳「已連動 KB」的資料夾（設定頁選定，一次設定）。
          // 否則維持原本的 BSOS Record/<project> 路徑行為。
          const ai = archive.aiDesktop;
          const aiActive = !!(ai?.enabled && ai.baseUrl && ai.folderId);
          // 目的資料夾優先序：AI Desktop 連動資料夾 → 使用者選定的 Drive 資料夾
          // → 傳統 BSOS Record/<project> 路徑（未選資料夾時的回退，行為與舊版一致）
          const folderId = aiActive
            ? ai.folderId
            : archive.driveFolderId ||
              (await drive.ensureFolderPath([
                sanitizeSegment(archive.subfolder) || 'BSOS Record',
                sanitizeSegment(meta?.project ?? ''),
              ]));
          const file = await getRecordingFile(payload.result.fileName);
          const uploaded = await drive.uploadResumable({
            file,
            name: payload.result.fileName,
            parentId: folderId,
            mimeType: baseMimeType(config?.mimeType || 'video/webm'),
            onProgress: (p) => {
              uploadProgress = p;
              pushUpdate();
            },
          });
          driveLink = uploaded.webViewLink;
          if (archive.writeSidecar) {
            await drive.uploadSmallJson(`${sidecarBase}.meta.json`, sidecarJson, folderId);
          }
          // AI Desktop 回呼：排入轉錄佇列＋帶錄影實際起迄（建立獨立的
          // 「📹 會議錄影」事件，時間軸正確）；回傳的配對資訊回流到結果卡。
          // 失敗絕不影響錄影結果——檔案已在 KB 資料夾，資料夾同步會補處理。
          if (aiActive) {
            const recStart = current?.startedAt ?? Date.now() - payload.result.durationMs;
            const ingestParams = {
              fileId: uploaded.id,
              fileName: payload.result.fileName,
              folderId: ai.folderId,
              mimeType: baseMimeType(config?.mimeType || 'video/webm'),
              recordingStartedAt: new Date(recStart).toISOString(),
              recordingEndedAt: new Date(recStart + payload.result.durationMs).toISOString(),
            };
            try {
              const { notifyIngest } = await import('@/core/storage/aiDesktop');
              const token = await new DriveAuth().getToken(false);
              const outcome = await notifyIngest(ai.baseUrl, token, ingestParams);
              if (outcome) {
                aiMeta = {
                  queued: outcome.status === 'queued' || outcome.status === 'duplicate',
                  matchedTitle: outcome.matched?.title ?? null,
                  tags: outcome.matched?.tags ?? [],
                };
                // opportunistically flush any earlier failed callbacks now that
                // the backend is reachable again.
                void drainIngestQueue();
              } else {
                // reached the backend but it didn't confirm → persist for retry.
                await enqueueIngest({ baseUrl: ai.baseUrl, ...ingestParams });
                aiMeta = { queued: true, matchedTitle: null, tags: [] };
              }
            } catch (e) {
              // backend unreachable / token issue → the file is safely in Drive;
              // persist the callback so the event still gets created on retry.
              log.warn('AI Desktop ingest callback failed — queued for retry', e);
              await enqueueIngest({ baseUrl: ai.baseUrl, ...ingestParams }).catch(() => {});
              aiMeta = { queued: true, matchedTitle: null, tags: [] };
            }
          }
        } catch (e) {
          if (driveLink) {
            // 主檔已上傳成功、只是後續加值（sidecar 等）失敗：照舊提示即可
            log.error('post-upload extras failed (file already in Drive)', e);
            lastError = serializeError(e);
          } else {
            // C-3：影片已在本機——上傳失敗不再只留 log，改排入補上傳佇列。
            // OPFS 暫存保留（下方 cleanup 會跳過），連線恢復後自動重傳；
            // 結果卡顯示「⏳ 已排入補上傳」而不是嚇人的錯誤。
            log.error('drive upload failed — queued for re-upload (local copy is safe)', e);
            const ai = archive.aiDesktop;
            const aiActive = !!(ai?.enabled && ai.baseUrl && ai.folderId);
            const recStart = current?.startedAt ?? Date.now() - payload.result.durationMs;
            await enqueueUpload({
              fileName: payload.result.fileName,
              mimeType: baseMimeType(config?.mimeType || 'video/webm'),
              folderId: aiActive ? ai.folderId : archive.driveFolderId || null, // null = 補上傳時走 ensureFolderPath 路徑模式
              subfolder: sanitizeSegment(archive.subfolder) || 'BSOS Record',
              project: sanitizeSegment(meta?.project ?? ''),
              aiActive,
              aiBaseUrl: ai?.baseUrl ?? '',
              aiFolderId: ai?.folderId ?? '',
              recordingStartedAt: new Date(recStart).toISOString(),
              recordingEndedAt: new Date(recStart + payload.result.durationMs).toISOString(),
              writeSidecar: !!archive.writeSidecar,
              sidecarJson,
            });
            uploadQueued = true;
          }
        } finally {
          uploadProgress = null;
          // 上傳前後刷新連線狀態快取（C-4；fail-soft、不阻塞收尾流程）
          void refreshConnectionState('after-upload');
        }
      }

      // 可選：存檔後開啟所選 Drive 資料夾，直接拖放上傳
      if (archive.enabled && archive.openDriveAfterSave && archive.activeDriveLink) {
        void chrome.tabs.create({ url: archive.activeDriveLink }).catch(() => {});
      }
      // 匯出成功才刪暫存；已排入補上傳時**保留 OPFS 檔**（成功重傳後才由
      // drainUploadQueue 清理；blobUrl 隨 offscreen 關閉自動釋放，不會洩漏）
      if (!uploadQueued) {
        await send('offscreen', 'rec/cleanup', {
          blobUrl: payload.blobUrl,
          fileName: payload.result.fileName,
        }).catch((e) => log.warn('cleanup failed', e));
      }
      lastResult = { ...payload.result, driveLink, aiDesktop: aiMeta, uploadQueued };
      // 「最近錄製」清單（popup 直接讀 storage）；寫失敗不影響存檔結果
      {
        const ai = archive.aiDesktop;
        const aiActive = archive.enabled && !!ai?.enabled && !!ai.baseUrl && !!ai.folderId;
        const driveActive = archive.enabled && archive.uploadToDrive && archive.driveAuthEnabled;
        await addRecent({
          fileName: payload.result.fileName,
          dest: aiActive ? 'ai' : driveActive ? 'drive' : 'local',
          folder:
            aiActive ? ai.folderName || ai.kbName
            : driveActive ? archive.driveFolderName || archive.subfolder || 'BSOS Record'
            : archive.enabled ? sanitizeSegment(archive.subfolder) || 'BSOS Record'
            : '',
          link: driveLink,
          at: Date.now(),
        }).catch(() => {});
      }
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
    const files = await listRecordingFiles(current?.fileName ?? null);
    // 補上傳佇列中的檔案不是孤兒：保留給 drainUploadQueue，避免使用者誤刪
    try {
      const queued = new Set(await pendingUploadFileNames());
      return queued.size > 0 ? files.filter((f) => !queued.has(f.name)) : files;
    } catch {
      return files;
    }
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

  // ---------- 會議結束偵測（DESIGN.md §16） ----------
  // 錄影中的分頁從「會議頁」導航到「非會議頁」（散會後跳回首頁/關閉視訊）
  // → 自動停止並存檔，避免錄到散會後的閒置畫面、也免去手動操作。
  // 比對基準 = 錄影開始時的 URL；patterns 沿用 meetingPrompt 設定。
  // 分頁直接關閉的情況見下方 tabs.onRemoved。
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!current || tabId !== current.tabId || !changeInfo.url) return;
    if (sm.state !== 'recording' && sm.state !== 'paused') return;
    const startUrl = current.startUrl;
    if (!startUrl) return; // 沒抓到起始 URL → 偵測停用（fail-safe：不誤停）
    void (async () => {
      try {
        const { meetingPrompt } = await loadSettings();
        const patterns = meetingPrompt?.patterns ?? [];
        const wasMeeting = patterns.some((p) => startUrl.includes(p));
        const stillMeeting = patterns.some((p) => changeInfo.url!.includes(p));
        if (wasMeeting && !stillMeeting) {
          log.info('meeting page left — auto-stopping recording', changeInfo.url);
          await stopSession('MEETING_ENDED');
        }
      } catch (e) {
        log.warn('meeting-end detection failed (recording continues)', e);
      }
    })();
  });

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
      // 已經在 idle 時 tryTransition 不會觸發 onChange，badge 得自己刷一次才會熄
      if (!sm.tryTransition('idle')) void applyAlertBadge();
      pushUpdate();  // broadcast the cleared error so the popup banner closes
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
      // 重新連線成功 → 立即補上傳佇列＋刷新狀態快取（C-3/C-4；不阻塞回應）
      void drainUploads(true, 'drive-connect');
      void refreshConnectionState('drive-connect');
      return { email: await auth.getEmail() };
    },
    // C-4：popup 只讀快取（毫秒級），實際檢查一律由 background 事件驅動
    'status/get': () => connectionState,
    // C-3：補送佇列水位（popup「⏳ N 部錄影待補上傳」＋精靈/摘要顯示）
    'queue/status': () => queueStatus(),
    // popup 開啟時觸發補上傳（interactive 可跳授權）；drain 可能要傳大檔，
    // 立即回應、背景進行，結果由 status/update 推播回來
    'queue/drain': ({ interactive }) => {
      void drainUploads(interactive, 'popup');
    },
    'drive/status': async () => {
      const auth = new DriveAuth();
      const customId = await loadSecret(DRIVE_CLIENT_ID_SECRET);
      const base = {
        hasCustomId: customId != null,
        customTail: customId ? customId.slice(0, 6) : null, // 只回前 6 碼，足以辨識、不足以外洩
        hasCustomSecret: (await loadSecret(DRIVE_CLIENT_SECRET_SECRET)) != null,
        hasRefreshToken: await hasDriveRefreshToken(),
      };
      const mode = await auth.mode();
      // configured 只看「有沒有可用的 client ID」，**不看** archive.driveAuthEnabled：
      // 那是「是否把 Drive 當儲存位置」的旗標，而儲存位置又要等連線成功才能選——
      // 拿它當連線狀態的前置條件會鎖死整條首次設定流程（永遠連不上）。
      if (mode === 'none') {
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
        // client ID 移除後 secret 已無意義，一併清除
        await clearSecret(DRIVE_CLIENT_SECRET_SECRET);
      } else {
        await saveSecret(DRIVE_CLIENT_ID_SECRET, clientId.trim());
      }
      // 換 ID 後舊 token / refresh token 必然失效：一併清除
      await resetDriveWebAuth();
    },
    'drive/setClientSecret': async ({ clientSecret }) => {
      if (clientSecret === null || clientSecret.trim() === '') {
        await clearSecret(DRIVE_CLIENT_SECRET_SECRET);
      } else {
        await saveSecret(DRIVE_CLIENT_SECRET_SECRET, clientSecret.trim());
      }
      // 切換授權流程（implicit ↔ code flow）：舊 token / refresh token 全部作廢
      await resetDriveWebAuth();
    },
    // 設定 → 連線設定 → Google Drive → 歸檔資料夾的瀏覽器（docs/design/drive-folder-browser.md）。
    // 每個請求先確認 scope：1.7.0 期間連結的帳號只有 drive.file，清單會「安靜地」少一大半。
    'drive/listChildren': async ({ parent, driveId, pageToken }) => {
      const drive = new DriveClient();
      await drive.ensureBrowseScope();
      if (parent === LIST_SHARED_DRIVES) return drive.listSharedDrives(pageToken);
      if (parent === LIST_SHARED_WITH_ME) return drive.listSharedWithMe(pageToken);
      return drive.listChildren(parent, { driveId, pageToken });
    },
    'drive/resolveShortcut': async ({ targetId }) => {
      const drive = new DriveClient();
      await drive.ensureBrowseScope();
      return drive.resolveShortcut(targetId);
    },
    'drive/createFolder': async ({ name, parentId }) => {
      const drive = new DriveClient();
      await drive.ensureBrowseScope();
      return drive.createFolder(name, parentId);
    },
    'drive/reauthorize': async () => {
      await new DriveAuth().reauthorize();
      // 與 drive/connect 相同：授權更新後補上傳＋刷新狀態快取（不阻塞回應）
      void drainUploads(true, 'drive-reauthorize');
      void refreshConnectionState('drive-reauthorize');
    },
    'aidesktop/folders': async ({ baseUrl }) => {
      // 一次性設定流程：health 驗證網址 → 互動式取 token → 拉已連動資料夾。
      // host permission 已由 popup 在使用者手勢中請求。
      const { probeHealth, fetchLinkedFolders } = await import('@/core/storage/aiDesktop');
      const health = await probeHealth(baseUrl);
      if (!health.ok) {
        const key =
          health.kind === 'notfound' ? 'aiDesktopHealth404'
          : health.kind === 'notai' ? 'aiDesktopHealthNotAi'
          : 'aiDesktopUnreachable';
        throw new Error(`${t(key)}（${health.detail}）`);
      }
      const token = await new DriveAuth().getToken(true);
      return fetchLinkedFolders(baseUrl, token);
    },
    'aidesktop/createFolder': async ({ baseUrl, name }) => {
      const { createLinkedFolder } = await import('@/core/storage/aiDesktop');
      const token = await new DriveAuth().getToken(true);
      return createLinkedFolder(baseUrl, token, name);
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
      // 優先彈出提醒 popup；開不出來（瀏覽器不在前景、分頁不是使用中分頁、Chrome 拒絕）才發系統通知
      if (await openReminderPopup(tabId)) return;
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

  /**
   * 以「提醒模式」打開 popup（docs/design/meeting-reminder-popup.md）。
   *
   * 提醒模式沒有錄影按鈕：openPopup 打開的 popup 不算使用者啟動擴充功能，Chrome 不允許它
   * 擷取分頁（Chrome 152 實測）。它只負責引導使用者點工具列圖示——點下去打開的才是能錄影的 popup。
   *
   * 前提：分頁是所在視窗的使用中分頁，而且視窗在前景。否則 popup 會開在別的分頁上，
   * 或根本開不出來。實測偶爾仍會回「Failed to open popup」，所以失敗一律回 false 讓呼叫端改發通知。
   * 失敗時旗標要收回，免得使用者 10 秒內自己點圖示時被當成提醒模式。
   *
   * @param requireFocus 通知被點擊時視窗剛被帶到前景，focused 狀態可能還沒更新，不檢查
   */
  async function openReminderPopup(tabId: number, requireFocus = true): Promise<boolean> {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active) return false;
      if (requireFocus && !(await chrome.windows.get(tab.windowId)).focused) return false;
      const pending: PendingReminder = { tabId, at: Date.now() };
      await chrome.storage.session.set({ [REMINDER_KEY]: pending });
      await chrome.action.openPopup({ windowId: tab.windowId });
      return true;
    } catch (e) {
      log.info('reminder popup unavailable — falling back', e);
      await chrome.storage.session.remove(REMINDER_KEY).catch(() => {});
      return false;
    }
  }

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' || !tab.url) return;
    void maybePromptMeeting(tabId, tab.url, tab.title);
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    promptedTabs.delete(tabId);
  });

  // 錄製中的分頁被關閉 → 停止並存檔。
  //
  // 純麥克風模式沒有任何分頁串流，offscreen 端的 track `ended` 事件不會觸發，
  // 這裡是它唯一的停止路徑。其餘模式此監聽與 track `ended` 會競爭，兩邊都安全：
  // 狀態機守門擋掉較慢的那次，而 offscreen 的 `session.stop()` 本身冪等。
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (!current || tabId !== current.tabId) return;
    if (sm.state !== 'recording' && sm.state !== 'paused') return;
    log.info('recording tab closed — auto stop');
    void stopSession('TAB_CLOSED');
  });

  chrome.notifications?.onClicked.addListener((notifId) => {
    if (!notifId.startsWith(MEETING_NOTIF_PREFIX)) return;
    const tabId = Number(notifId.slice(MEETING_NOTIF_PREFIX.length));
    void (async () => {
      try {
        await chrome.notifications.clear(notifId);
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (tab?.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
        // 帶回分頁後同樣以提醒模式打開 popup（引導點圖示）；開不出來就停在分頁上，通知文案已說明下一步
        await openReminderPopup(tabId, false);
      } catch {
        /* 分頁已關閉等情況：通知已清掉，不需要其他處理 */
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

  // 工具列圖示固定使用新版品牌圖示（/icon/*.png）；
  // v3 起主題只影響 popup 深淺色，不再切換工具列圖示。

  // --- AI Desktop ingest retry: re-deliver any failed callbacks so a recording
  //     that reached Drive always ends up with its calendar event. Triggered on
  //     SW wake, browser startup, and a periodic alarm (idempotent server-side). ---
  void drainIngestQueue();
  chrome.runtime.onStartup?.addListener(() => void drainIngestQueue());
  // --- C-3/C-4：檔案級補上傳＋連線狀態常駐化。SW 醒來先還原快取再刷新、
  //     順手補上傳；periodic alarm 兜底（上傳 10 分鐘、狀態 15 分鐘）。 ---
  void restoreConnectionState().then(() => {
    void refreshConnectionState('sw-start');
    void drainUploads(false, 'sw-start');
  });
  chrome.runtime.onStartup?.addListener(() => void drainUploads(false, 'browser-start'));
  try {
    chrome.alarms?.create('ai-ingest-retry', { periodInMinutes: 5 });
    chrome.alarms?.create('ai-upload-retry', { periodInMinutes: 10 });
    chrome.alarms?.create('conn-refresh', { periodInMinutes: 15 });
    chrome.alarms?.onAlarm.addListener((a) => {
      if (a.name === 'ai-ingest-retry') void drainIngestQueue();
      if (a.name === 'ai-upload-retry') void drainUploads(false, 'alarm');
      if (a.name === 'conn-refresh') void refreshConnectionState('alarm');
    });
  } catch (e) {
    log.warn('retry alarm setup failed', e);
  }

  log.info('background ready');
});
