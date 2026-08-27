/**
 * AI Desktop 後端串接 client。
 *
 * 設計原則（與本專案一致）：
 * - 隱私優先：只有使用者在設定頁明確「連線」過的網址才會被呼叫；
 *   host permission 採 optional，按下連線時才針對該網址請求一次授權。
 * - 容錯優先：所有呼叫都有 timeout；轉錄回呼失敗**絕不**影響錄影檔
 *   （檔案已在 Drive，後端的資料夾同步會自動補處理）。
 * - 認證零負擔：直接重用既有的 Drive OAuth token（後端用 Google tokeninfo
 *   驗證），使用者不需要任何額外帳號或金鑰。
 */
import { createLogger } from '@/shared/logger';

const log = createLogger('aiDesktop');

const FETCH_TIMEOUT_MS = 10_000;

/**
 * 本擴充功能的 client 識別（X-Extension-Client header）。
 * 範圍隔離契約：帶此 header 時，後端的資料夾清單只會列出「由本擴充功能
 * 建立」的資料夾，且新建的資料夾會被打上此標記；舊版後端不認識此 header
 * 會直接忽略（graceful degradation——行為回到未隔離的完整清單）。
 */
const EXTENSION_CLIENT = 'capyture';

export interface LinkedFolder {
  kb_id: string;
  kb_name: string;
  folder_id: string;
  folder_name: string;
}

export interface LinkedFoldersResult {
  email: string;
  folders: LinkedFolder[];
}

/** 正規化使用者輸入的網址：補 https、去尾斜線與空白。回 null = 格式無效。 */
export function normalizeBaseUrl(raw: string): string | null {
  let s = (raw || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (!u.hostname) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export type HostPermissionResult =
  | { ok: true }
  | { ok: false; reason: 'denied' | 'gesture' | 'manifest' | 'error'; detail: string };

/**
 * 針對該網址請求 host permission（一次性；已授權則直接回 true）。
 *
 * 直接呼叫 `request`（不先 `contains`）：已授權時 request 會靜默回 true，
 * 而先 await 別的 API 可能消耗使用者手勢、害 request 被瀏覽器拒絕。
 * 失敗時回傳可診斷的 reason，設定頁能顯示「該怎麼辦」而不是一句死話。
 */
export async function ensureHostPermission(baseUrl: string): Promise<HostPermissionResult> {
  const origin = `${new URL(baseUrl).origin}/*`;
  try {
    const granted = await chrome.permissions.request({ origins: [origin] });
    if (granted) return { ok: true };
    // request 回 false = 使用者在彈窗按了拒絕
    return { ok: false, reason: 'denied', detail: origin };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('host permission request failed', msg);
    // 已授權但 request 因手勢問題丟錯的罕見情況：contains 補救一次
    try {
      if (await chrome.permissions.contains({ origins: [origin] })) return { ok: true };
    } catch {
      /* fallthrough */
    }
    if (/user gesture/i.test(msg)) return { ok: false, reason: 'gesture', detail: msg };
    if (/optional permissions|manifest/i.test(msg)) return { ok: false, reason: 'manifest', detail: msg };
    return { ok: false, reason: 'error', detail: msg };
  }
}

async function fetchJson<T>(
  url: string,
  init: RequestInit & { driveToken?: string } = {},
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      // 所有 API 呼叫一律帶上 client 識別；只有 linked-folders / folders
      // 兩個端點會用到（範圍隔離），其餘端點後端會忽略。
      'X-Extension-Client': EXTENSION_CLIENT,
      ...((init.headers as Record<string, string> | undefined) ?? {}), // 呼叫端自帶 headers 不可被整包蓋掉
      ...(init.driveToken ? { 'X-Gdrive-Token': init.driveToken } : {}),
    };
    const res = await fetch(url, { ...init, headers, signal: controller.signal });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { detail?: string };
        if (body?.detail) detail = body.detail;
      } catch {
        /* non-JSON error body */
      }
      throw new Error(detail);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export type HealthProbe =
  | { ok: true }
  | { ok: false; kind: 'network' | 'notfound' | 'notai'; detail: string };

/** 健康檢查：確認網址指向 AI Desktop（不需要 token），失敗時回可診斷的原因。 */
export async function probeHealth(baseUrl: string): Promise<HealthProbe> {
  const url = `${baseUrl}/api/extension/health`;
  let res: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      res = await fetch(url, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    // 完全連不上：服務沒啟動、網址/埠錯、防火牆
    const detail = e instanceof Error ? e.message : String(e);
    log.warn('health probe network failure', detail);
    return { ok: false, kind: 'network', detail };
  }
  if (res.status === 404) {
    // 連得上但沒有這個端點：通常是「填到前端網址」或「後端還是舊版（沒重啟）」
    return { ok: false, kind: 'notfound', detail: `404 @ ${url}` };
  }
  try {
    const body = (await res.json()) as { ok?: boolean; service?: string };
    if (body?.ok === true && body?.service === 'ai-desktop') return { ok: true };
    return { ok: false, kind: 'notai', detail: `unexpected body @ ${url}` };
  } catch {
    return { ok: false, kind: 'notai', detail: `non-JSON response (HTTP ${res.status}) @ ${url}` };
  }
}

/** 取得「已連動 KB 的 Drive 資料夾」清單（設定頁下拉選單的資料來源）。
 *  範圍隔離：新版後端只回傳由本擴充功能建立的資料夾（見 EXTENSION_CLIENT）。 */
export async function fetchLinkedFolders(baseUrl: string, driveToken: string): Promise<LinkedFoldersResult> {
  return fetchJson<LinkedFoldersResult>(`${baseUrl}/api/extension/linked-folders`, { driveToken });
}

/** 「＋新增資料夾」：請後端一步建立 Drive 資料夾＋對應 KB，回傳可直接選用的項目。
 *  新版後端會把資料夾標記為本擴充功能所建（之後才會出現在 fetchLinkedFolders 清單）。 */
export async function createLinkedFolder(
  baseUrl: string,
  driveToken: string,
  name: string,
): Promise<LinkedFolder> {
  return fetchJson<LinkedFolder>(`${baseUrl}/api/extension/folders`, {
    method: 'POST',
    driveToken,
    body: JSON.stringify({ name }),
  });
}

export interface IngestOutcome {
  status: 'queued' | 'duplicate';
  kb_name: string;
  recording_event_id: string | null;
  /** 後端以「錄影實際時間」配對到的原始會議（原事件不被修改） */
  matched: { title: string; start_at: string; end_at: string; tags: string[]; meeting_id: string | null } | null;
}

/**
 * 上傳完成回呼：請後端把這個檔案排入轉錄佇列，並建立獨立的「📹 會議錄影」
 * 事件（實際起迄＝正確時間軸）。後端佇列是 append-safe 的（前一支還在轉錄
 * 時，後到的檔案會排隊不會被丟掉）。
 * 失敗回 null——檔案已安全躺在 KB 資料夾，下次資料夾同步會自動補處理。
 */
export async function notifyIngest(
  baseUrl: string,
  driveToken: string,
  params: {
    fileId: string;
    fileName: string;
    folderId: string;
    mimeType?: string;
    recordingStartedAt?: string; // UTC ISO
    recordingEndedAt?: string;
  },
): Promise<IngestOutcome | null> {
  try {
    const res = await fetchJson<IngestOutcome>(`${baseUrl}/api/extension/ingest`, {
      method: 'POST',
      driveToken,
      body: JSON.stringify({
        file_id: params.fileId,
        file_name: params.fileName,
        folder_id: params.folderId,
        mime_type: params.mimeType ?? null,
        recording_started_at: params.recordingStartedAt ?? null,
        recording_ended_at: params.recordingEndedAt ?? null,
      }),
    });
    log.info('ingest callback ok', res.status, params.fileName, res.matched?.title ?? '(no match)');
    return res;
  } catch (e) {
    log.warn('ingest callback failed (folder sync will pick the file up later)', e);
    return null;
  }
}
