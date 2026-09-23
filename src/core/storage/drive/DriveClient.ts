/**
 * Google Drive 直傳 client（在 background SW 執行）。
 *
 * 容錯設計：
 * - resumable upload：分段 8MB，網路錯誤/5xx 指數退避（max 5），
 *   每次失敗先向 session 查詢「已收到多少 byte」，從斷點續傳，絕不重頭
 * - 401 → invalidate token 重取一次
 * - 分段 PUT 走 session capability URL，不需重複帶 Authorization
 * - 記憶體：File.slice() 串流自磁碟，不會整檔載入
 *
 * 共用雲端硬碟：所有 files 呼叫都帶 supportsAllDrives=true。沒有這個參數，
 * 目的資料夾在共用雲端硬碟裡時建立資料夾與上傳一律 404——即使使用者選得到它。
 * 對我的雲端硬碟的呼叫沒有副作用（只擴大可存取範圍）。見 docs/design/drive-folder-browser.md。
 */
import { AppError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import { DriveAuth } from '@/core/auth/DriveAuth';
import {
  FOLDER_MIME,
  MY_DRIVE_ROOT,
  SHORTCUT_MIME,
  driveErrorCode,
  entriesFromFiles,
  entryFromDrive,
  entryFromFile,
  entryFromShortcutTarget,
  escapeQueryValue,
  hasFullDriveScope,
  type ApiDrive,
  type ApiFile,
  type DriveEntry,
  type DriveEntryPage,
} from './driveEntries';

const log = createLogger('drive');

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
/** 讓 files 端點看得到共用雲端硬碟的項目（見檔頭說明） */
const ALL_DRIVES = 'supportsAllDrives=true';
/** 清單類查詢另外需要這個，結果才會包含共用雲端硬碟裡的項目 */
const LIST_ALL_DRIVES = 'supportsAllDrives=true&includeItemsFromAllDrives=true';
/** 瀏覽器清單要的欄位：一次拿齊，不為了權限或捷徑目標再逐筆補查 */
const ENTRY_FIELDS = 'id,name,mimeType,driveId,trashed,capabilities/canAddChildren,shortcutDetails(targetId,targetMimeType)';
/** 每層清單一頁的筆數 */
const PAGE_SIZE = 100;
/** 256KB 的倍數（resumable 規格要求） */
const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_RETRIES = 5;
/** 中繼 API（查詢／建資料夾／開 session）逾時 */
const API_TIMEOUT_MS = 30_000;
/** 單一 8MB 分段的上傳逾時：慢速上行也要留餘裕，但不能無限等 */
const CHUNK_TIMEOUT_MS = 120_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 帶逾時的 fetch。fetch 本身沒有預設逾時——網路半斷（TCP 卡住不 RST）時
 * promise 會永遠 pending，上層的 saving 狀態就此卡死、佇列也不會往前走。
 * AbortController 是唯一能真正中止請求並釋放連線的方式。
 */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface DriveUploadResult {
  id: string;
  webViewLink: string | null;
}

export class DriveClient {
  #auth = new DriveAuth();

  /** 帶 token 的 fetch；401 自動刷新重試一次 */
  async #authedFetch(url: string, init?: RequestInit, retryOn401 = true): Promise<Response> {
    const token = await this.#auth.getToken(false);
    const res = await fetchWithTimeout(
      url,
      {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), Authorization: `Bearer ${token}` },
      },
      API_TIMEOUT_MS,
    );
    if (res.status === 401 && retryOn401) {
      log.warn('401 — refreshing token');
      await this.#auth.invalidate(token);
      return this.#authedFetch(url, init, false);
    }
    return res;
  }

  /** 瀏覽器清單的 GET：成功回 JSON，失敗拋出分流過的 AppError（見 #errorFor） */
  async #getJson<T>(url: string, what: string): Promise<T> {
    const res = await this.#authedFetch(url);
    if (!res.ok) throw await this.#errorFor(res, what);
    return (await res.json()) as T;
  }

  /**
   * Drive 錯誤回應 → AppError。分流規則在 driveErrorCode（純函式、selfcheck 有測）；
   * 這裡只負責讀出 reason，並把原始狀態碼與 reason 留在訊息裡方便回報。
   * 讀不到錯誤內容（非 JSON 錯誤頁）時退回只看狀態碼。
   */
  async #errorFor(res: Response, what: string): Promise<AppError> {
    let reason = '';
    try {
      const body = (await res.json()) as { error?: { errors?: { reason?: string }[] } };
      reason = body.error?.errors?.[0]?.reason ?? '';
    } catch {
      /* 非 JSON 錯誤頁 */
    }
    return new AppError(driveErrorCode(res.status, reason), `${what}: HTTP ${res.status}${reason ? ` (${reason})` : ''}`);
  }

  /**
   * 瀏覽／建立資料夾前的權限檢查：token 沒有完整 drive scope 就拋 DRIVE_SCOPE_UPGRADE，
   * popup 據此顯示「重新授權」，而不是一份少了大半資料夾的清單（原因見 hasFullDriveScope）。
   * 上傳路徑**不**呼叫這個：舊 scope 上傳到自己建立的資料夾照常可用，不能因此擋錄影歸檔。
   * 查不到 scope（null）一律放行。
   */
  async ensureBrowseScope(): Promise<void> {
    const scope = await this.#auth.grantedScope();
    if (scope !== null && !hasFullDriveScope(scope)) {
      throw new AppError('DRIVE_SCOPE_UPGRADE', `granted scope lacks full drive access: ${scope}`);
    }
  }

  /** 依路徑逐層 find-or-create 資料夾（從我的雲端硬碟根開始），回傳最深層 folderId */
  async ensureFolderPath(segments: string[]): Promise<string> {
    let parent = MY_DRIVE_ROOT;
    for (const seg of segments.map((s) => s.trim()).filter(Boolean)) {
      parent = (await this.#ensureFolder(seg, parent)).id!;
    }
    return parent;
  }

  /**
   * 在 parentId 底下 find-or-create 名為 name 的資料夾，回傳該資料夾的完整欄位。
   * 同名已存在就沿用，避免使用者連按「建立」或補上傳時長出一排同名資料夾。
   */
  async #ensureFolder(name: string, parentId: string): Promise<ApiFile> {
    // 先前只把反斜線刪掉、不是跳脫：名稱含反斜線時永遠找不到既有資料夾，每次都重建一個
    const q = encodeURIComponent(
      `name='${escapeQueryValue(name)}' and '${escapeQueryValue(parentId)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
    );
    const found = await this.#authedFetch(`${API}/files?q=${q}&fields=files(${ENTRY_FIELDS})&pageSize=1&${LIST_ALL_DRIVES}`);
    if (found.ok) {
      const data = (await found.json()) as { files?: ApiFile[] };
      const hit = data.files?.[0];
      if (hit?.id) return hit;
    }
    const created = await this.#authedFetch(`${API}/files?fields=${ENTRY_FIELDS}&${ALL_DRIVES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    // 走與清單相同的錯誤分流。上傳路徑（ensureFolderPath）不受影響：background 攔的是任何
    // 錯誤並排入補上傳，不看錯誤碼；瀏覽器的「建立」則需要正確的原因——一律報
    // DRIVE_UPLOAD_FAILED 會顯示「上傳失敗，影片已存在本機」，建資料夾時那句是錯的。
    if (!created.ok) throw await this.#errorFor(created, `create folder "${name}"`);
    return (await created.json()) as ApiFile;
  }

  /**
   * 列出某個資料夾底下「可以當歸檔目的地」的項目：子資料夾＋指向資料夾的捷徑。
   *
   * @param driveId 父資料夾所在的共用雲端硬碟；我的雲端硬碟／與我共用傳 null。
   *   共用雲端硬碟內必須用 corpora=drive 指定磁碟，否則 Drive 預設只查使用者語料，
   *   會漏掉從未開啟過的子資料夾。
   */
  async listChildren(parentId: string, opts: { driveId?: string | null; pageToken?: string | null } = {}): Promise<DriveEntryPage> {
    const q = `'${escapeQueryValue(parentId)}' in parents and trashed=false and (mimeType='${FOLDER_MIME}' or mimeType='${SHORTCUT_MIME}')`;
    const params = new URLSearchParams({
      q,
      fields: `nextPageToken,files(${ENTRY_FIELDS})`,
      orderBy: 'name_natural', // 「2」排在「10」前面，符合人的直覺
      pageSize: String(PAGE_SIZE),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (opts.driveId) {
      params.set('corpora', 'drive');
      params.set('driveId', opts.driveId);
    }
    if (opts.pageToken) params.set('pageToken', opts.pageToken);
    const data = await this.#getJson<{ files?: ApiFile[]; nextPageToken?: string }>(`${API}/files?${params}`, 'list children');
    return { entries: entriesFromFiles(data.files), nextPageToken: data.nextPageToken ?? null };
  }

  /** 列出使用者可存取的共用雲端硬碟（瀏覽器的「共用雲端硬碟」清單層） */
  async listSharedDrives(pageToken?: string | null): Promise<DriveEntryPage> {
    const params = new URLSearchParams({
      fields: 'nextPageToken,drives(id,name,capabilities/canAddChildren)',
      pageSize: String(PAGE_SIZE),
    });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await this.#getJson<{ drives?: ApiDrive[]; nextPageToken?: string }>(`${API}/drives?${params}`, 'list shared drives');
    const entries: DriveEntry[] = [];
    for (const d of data.drives ?? []) {
      const e = entryFromDrive(d);
      if (e) entries.push(e);
    }
    return { entries, nextPageToken: data.nextPageToken ?? null };
  }

  /** 列出「與我共用」的資料夾與資料夾捷徑（瀏覽器的「與我共用」清單層） */
  async listSharedWithMe(pageToken?: string | null): Promise<DriveEntryPage> {
    const params = new URLSearchParams({
      q: `sharedWithMe and trashed=false and (mimeType='${FOLDER_MIME}' or mimeType='${SHORTCUT_MIME}')`,
      fields: `nextPageToken,files(${ENTRY_FIELDS})`,
      orderBy: 'name_natural',
      pageSize: String(PAGE_SIZE),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const data = await this.#getJson<{ files?: ApiFile[]; nextPageToken?: string }>(`${API}/files?${params}`, 'list shared with me');
    return { entries: entriesFromFiles(data.files), nextPageToken: data.nextPageToken ?? null };
  }

  /**
   * 捷徑 → 真正的資料夾。目標已刪除、不是資料夾、或看不到（404）時拋
   * DRIVE_TARGET_UNAVAILABLE，UI 顯示明確原因而不是默默失敗。
   */
  async resolveShortcut(targetId: string): Promise<DriveEntry> {
    const params = new URLSearchParams({ fields: ENTRY_FIELDS, supportsAllDrives: 'true' });
    const file = await this.#getJson<ApiFile>(`${API}/files/${encodeURIComponent(targetId)}?${params}`, 'resolve shortcut');
    const entry = entryFromShortcutTarget(file);
    if (!entry) throw new AppError('DRIVE_TARGET_UNAVAILABLE', `shortcut target ${targetId} is not an available folder`);
    return entry;
  }

  /**
   * 在指定的父資料夾底下 find-or-create 資料夾（瀏覽器「建立」用）。
   * parentId 省略＝我的雲端硬碟根，與舊版 createRootFolder 行為相同。
   */
  async createFolder(name: string, parentId: string = MY_DRIVE_ROOT): Promise<DriveEntry> {
    const trimmed = name.trim();
    if (!trimmed) throw new AppError('INVALID_STATE', 'folder name is empty');
    const file = await this.#ensureFolder(trimmed, parentId);
    const entry = entryFromFile({ ...file, mimeType: FOLDER_MIME });
    if (!entry) throw new AppError('DRIVE_UPLOAD_FAILED', `create folder "${trimmed}": unexpected response`);
    return entry;
  }

  /** 大檔 resumable 上傳（斷點續傳 + 指數退避） */
  async uploadResumable(opts: {
    file: Blob;
    name: string;
    parentId: string;
    mimeType: string;
    onProgress?: (fraction: number) => void;
  }): Promise<DriveUploadResult> {
    const { file, name, parentId, mimeType, onProgress } = opts;

    const init = await this.#authedFetch(
      `${UPLOAD}/files?uploadType=resumable&fields=id,webViewLink&${ALL_DRIVES}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': mimeType,
          'X-Upload-Content-Length': String(file.size),
        },
        body: JSON.stringify({ name, parents: [parentId] }),
      },
    );
    if (!init.ok) throw new AppError('DRIVE_UPLOAD_FAILED', `init session: HTTP ${init.status}`);
    const session = init.headers.get('Location');
    if (!session) throw new AppError('DRIVE_UPLOAD_FAILED', 'no resumable session URL');

    let offset = 0;
    let retries = 0;
    while (offset < file.size) {
      const end = Math.min(offset + CHUNK_BYTES, file.size);
      let res: Response | null = null;
      try {
        res = await fetchWithTimeout(
          session,
          {
            method: 'PUT',
            headers: { 'Content-Range': `bytes ${offset}-${end - 1}/${file.size}` },
            body: file.slice(offset, end),
          },
          CHUNK_TIMEOUT_MS,
        );
      } catch {
        res = null; // 網路錯誤／逾時 → 走退避 + 斷點查詢（不會重頭傳）
      }

      if (res?.status === 308) {
        offset = this.#nextOffset(res, end);
        retries = 0;
        onProgress?.(offset / file.size);
      } else if (res?.ok) {
        onProgress?.(1);
        const data = (await res.json()) as { id: string; webViewLink?: string };
        log.info('upload complete:', name);
        return { id: data.id, webViewLink: data.webViewLink ?? null };
      } else if (res && [400, 401, 403, 404].includes(res.status)) {
        throw new AppError('DRIVE_UPLOAD_FAILED', `HTTP ${res.status}`);
      } else {
        if (++retries > MAX_RETRIES) {
          throw new AppError('DRIVE_UPLOAD_FAILED', `max retries (${MAX_RETRIES}) exceeded`);
        }
        const backoff = Math.min(30_000, 1000 * 2 ** retries);
        log.warn(`chunk failed — backoff ${backoff}ms then resume (attempt ${retries})`);
        await sleep(backoff);
        offset = await this.#queryOffset(session, file.size, offset);
      }
    }
    throw new AppError('DRIVE_UPLOAD_FAILED', 'upload loop ended unexpectedly');
  }

  /** 從 308 回應的 Range header 取得下一個 offset */
  #nextOffset(res: Response, fallback: number): number {
    const range = res.headers.get('Range'); // e.g. "bytes=0-8388607"
    const m = range?.match(/-(\d+)$/);
    return m?.[1] ? Number(m[1]) + 1 : fallback;
  }

  /** 向 session 查詢已接收的 byte 數（斷點續傳的關鍵） */
  async #queryOffset(session: string, total: number, fallback: number): Promise<number> {
    try {
      const res = await fetchWithTimeout(
        session,
        { method: 'PUT', headers: { 'Content-Range': `bytes */${total}` } },
        API_TIMEOUT_MS,
      );
      if (res.status === 308) return this.#nextOffset(res, fallback);
      if (res.ok) return total;
    } catch {
      /* 查詢也失敗：用 fallback，下一輪重試 */
    }
    return fallback;
  }

  /** 小型 JSON（sidecar）multipart 一次上傳 */
  async uploadSmallJson(name: string, json: string, parentId: string): Promise<void> {
    const boundary = `wre-${Date.now()}`;
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify({ name, parents: [parentId] })}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${json}\r\n--${boundary}--`;
    const res = await this.#authedFetch(`${UPLOAD}/files?uploadType=multipart&fields=id&${ALL_DRIVES}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    if (!res.ok) log.warn(`sidecar upload failed: HTTP ${res.status}（不影響影片）`);
  }
}
