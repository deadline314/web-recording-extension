/**
 * Drive OAuth 統一入口，自動選擇驗證路徑：
 * - manifest 模式：發佈者內建 oauth2.client_id → chrome.identity.getAuthToken
 *   （Chrome 自行管理快取與續期）
 * - custom 模式：使用者自貼的 client ID（加密存本機）→ launchWebAuthFlow
 *   （getAuthToken 只認 manifest 的 ID，執行期 ID 必須走 WebAuthFlow）
 *
 * custom 模式依「是否另外提供 client secret」分兩條流程：
 * - 有 secret → Authorization Code Flow + PKCE（access_type=offline）：
 *   首次互動授權後取得 refresh token（加密存本機），之後全程靜默續期，
 *   不再要求重新登入。refresh token 失效（invalid_grant）時自動清除並退回授權流程。
 * - 無 secret → Implicit Flow（向後相容）：Google 不發 refresh token，
 *   token 一小時過期後依賴 Google session cookie 靜默重取，cookie 失效才跳互動授權。
 *
 * access token 一律快取在 chrome.storage.session（瀏覽器關閉即清除），
 * 過期前 60 秒視為失效。refresh token 屬長期機密，走 secrets 模組加密後
 * 存 chrome.storage.local。
 */
import { AppError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import { clearSecret, loadSecret, saveSecret } from '@/shared/secrets';
import { DRIVE_SCOPES } from '../../../drive.config';
import { ChromeIdentityAuth } from './ChromeIdentityAuth';

const log = createLogger('drive-auth');

const TOKEN_CACHE_KEY = 'drive-webauth-token';
export const DRIVE_CLIENT_ID_SECRET = 'driveClientId';
export const DRIVE_CLIENT_SECRET_SECRET = 'driveClientSecret';
export const DRIVE_REFRESH_TOKEN_SECRET = 'driveRefreshToken';

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const TOKENINFO_ENDPOINT = 'https://oauth2.googleapis.com/tokeninfo';
/** token endpoint 請求逾時（避免網路異常時無限懸置佇列） */
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
/** 過期前 60 秒視為失效 */
const EXPIRY_MARGIN_S = 60;

interface CachedToken {
  token: string;
  expiresAt: number;
  /** 授權到的 scope（空白分隔）；1.7.1 以前寫入的快取沒有這個欄位 */
  scope?: string;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

export type DriveAuthMode = 'manifest' | 'custom' | 'none';

/** 靜默取 token 的併發去重：多個呼叫端（上傳佇列、狀態檢查…）同時要 token 時只跑一條流程 */
let inflightSilent: Promise<string> | null = null;

/** 換 client ID / secret 或解除連線時呼叫：清 access token 快取與 refresh token */
export async function resetDriveWebAuth(): Promise<void> {
  await chrome.storage.session.remove(TOKEN_CACHE_KEY).catch(() => {});
  await clearSecret(DRIVE_REFRESH_TOKEN_SECRET).catch(() => {});
}

/** 是否已持有 refresh token（僅供 UI 顯示「長效授權已啟用」，不洩漏值） */
export async function hasDriveRefreshToken(): Promise<boolean> {
  return (await loadSecret(DRIVE_REFRESH_TOKEN_SECRET)) != null;
}

// ---------- PKCE / 編碼工具 ----------

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

export class DriveAuth {
  #manifest = new ChromeIdentityAuth();

  async mode(): Promise<DriveAuthMode> {
    if (this.#manifest.isConfigured()) return 'manifest';
    if (await loadSecret(DRIVE_CLIENT_ID_SECRET)) return 'custom';
    return 'none';
  }

  async getToken(interactive: boolean): Promise<string> {
    const mode = await this.mode();
    if (mode === 'manifest') return this.#manifest.getToken(interactive);
    if (mode === 'none') throw new AppError('DRIVE_NOT_CONFIGURED', 'no client id available');
    return this.#webToken(interactive);
  }

  /** token 失效（401）時呼叫：清除快取讓下次重取（refresh token 保留，續期時自我驗證） */
  async invalidate(token: string): Promise<void> {
    await chrome.storage.session.remove(TOKEN_CACHE_KEY).catch(() => {});
    if (this.#manifest.isConfigured()) await this.#manifest.invalidate(token);
  }

  /**
   * 目前 token 實際授權到的 scope（空白分隔）；null＝無從得知，呼叫端不應據此擋功能。
   *
   * 為什麼需要：續期（refresh token／靜默 implicit）沿用的是**當初同意過的** scope，
   * 程式要求的 scope 變大時不會自動升級。這種 token 呼叫 Drive API 不一定報錯，
   * 可能只是「安靜地」少回資料（drive.file 列資料夾只列本擴充功能建立的），
   * 所以要主動比對，見 driveEntries.hasFullDriveScope。
   *
   * - manifest 模式：scope 由 manifest 固定、Chrome 管理 → null
   * - 快取有記 scope → 直接回（不打網路）
   * - 1.7.1 以前寫入的快取沒記 → 問 tokeninfo 一次並補記；失敗回 null（不因查詢失敗擋功能）
   */
  async grantedScope(): Promise<string | null> {
    if ((await this.mode()) !== 'custom') return null;
    const token = await this.getToken(false);
    const cached = await this.#readEntry();
    if (cached?.token === token && cached.scope !== undefined) return cached.scope;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TOKEN_REQUEST_TIMEOUT_MS);
    try {
      // POST 表單而非 query string：token 不進任何網址／紀錄
      const res = await fetch(TOKENINFO_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ access_token: token }).toString(),
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const scope = ((await res.json()) as { scope?: unknown }).scope;
      if (typeof scope !== 'string') return null;
      if (cached?.token === token) {
        await chrome.storage.session.set({ [TOKEN_CACHE_KEY]: { ...cached, scope } }).catch(() => {});
      }
      return scope;
    } catch (e) {
      log.warn('tokeninfo lookup failed; scope unknown', e);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 重新授權（跳 Google 同意畫面），用來取得新增的 scope。
   *
   * 刻意繞過快取與 refresh token：getToken(true) 會先回快取或用舊 refresh token 續期，
   * 拿到的仍是舊 scope。成功時新 token／新 refresh token 覆蓋舊的；
   * 使用者取消或失敗時**什麼都不動**——既有的長效授權照常可用，上傳不受影響。
   */
  async reauthorize(): Promise<void> {
    const mode = await this.mode();
    if (mode === 'none') throw new AppError('DRIVE_NOT_CONFIGURED', 'no client id available');
    if (mode === 'manifest') {
      const old = await this.#manifest.getToken(false).catch(() => null);
      if (old) await this.#manifest.invalidate(old);
      await this.#manifest.getToken(true);
      return;
    }
    const clientId = await loadSecret(DRIVE_CLIENT_ID_SECRET);
    if (!clientId) throw new AppError('DRIVE_NOT_CONFIGURED', 'client id missing');
    const clientSecret = await loadSecret(DRIVE_CLIENT_SECRET_SECRET);
    if (clientSecret) await this.#codeFlow(clientId, clientSecret, true);
    else await this.#implicitFlow(clientId, true);
  }

  /** 顯示用 email：custom 模式拿不到授權帳號，回 null（UI 顯示通用文案） */
  async getEmail(): Promise<string | null> {
    return (await this.mode()) === 'manifest' ? this.#manifest.getEmail() : null;
  }

  async #webToken(interactive: boolean): Promise<string> {
    const cached = await this.#readCache();
    if (cached) return cached;
    if (interactive) return this.#acquire(true);
    // 靜默路徑併發去重（互動路徑必然來自使用者手勢，不需要）
    inflightSilent ??= this.#acquire(false).finally(() => {
      inflightSilent = null;
    });
    return inflightSilent;
  }

  async #acquire(interactive: boolean): Promise<string> {
    const clientId = await loadSecret(DRIVE_CLIENT_ID_SECRET);
    if (!clientId) throw new AppError('DRIVE_NOT_CONFIGURED', 'client id missing');
    const clientSecret = await loadSecret(DRIVE_CLIENT_SECRET_SECRET);

    if (clientSecret) {
      // 1) refresh token 靜默續期（正常情境的唯一路徑：無 UI、無 cookie 依賴）
      const refreshed = await this.#tryRefresh(clientId, clientSecret);
      if (refreshed) return refreshed;
      // 2) 沒有（或已失效的）refresh token → code flow；先靜默試探，需要時才互動
      try {
        return await this.#codeFlow(clientId, clientSecret, false);
      } catch (silent) {
        if (!interactive) throw this.#wrap(silent);
      }
      return this.#codeFlow(clientId, clientSecret, true);
    }

    // 無 secret：向後相容的 implicit flow
    try {
      return await this.#implicitFlow(clientId, false);
    } catch (silent) {
      if (!interactive) throw this.#wrap(silent);
    }
    return this.#implicitFlow(clientId, true);
  }

  // ---------- refresh token 續期 ----------

  /**
   * 以 refresh token 換新 access token。
   * - 無 refresh token → null（呼叫端進入授權流程）
   * - invalid_grant（已撤銷／過期）→ 清除 refresh token 後回 null
   * - 其他錯誤（網路、5xx）→ throw：屬暫時性問題，保留 refresh token 待下次重試
   */
  async #tryRefresh(clientId: string, clientSecret: string): Promise<string | null> {
    const refreshToken = await loadSecret(DRIVE_REFRESH_TOKEN_SECRET);
    if (!refreshToken) return null;
    const res = await this.#tokenRequest({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    if (res.error === 'invalid_grant') {
      log.warn('refresh token revoked/expired; clearing');
      await clearSecret(DRIVE_REFRESH_TOKEN_SECRET).catch(() => {});
      return null;
    }
    if (res.error || !res.access_token) {
      throw new AppError('DRIVE_AUTH_FAILED', `token refresh failed: ${res.error ?? 'no access_token'}`);
    }
    await this.#cacheToken(res.access_token, res.expires_in ?? 3600, res.scope);
    log.info('access token refreshed silently');
    return res.access_token;
  }

  // ---------- Authorization Code Flow + PKCE（有 secret） ----------

  async #codeFlow(clientId: string, clientSecret: string, interactive: boolean): Promise<string> {
    const redirectUri = chrome.identity.getRedirectURL();
    const { verifier, challenge } = await pkcePair();
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: DRIVE_SCOPES.join(' '),
      access_type: 'offline',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    // 互動授權才帶 prompt=consent：確保 Google 重新核發 refresh token
    if (interactive) params.set('prompt', 'consent');

    const redirect = await this.#launch(`${AUTH_ENDPOINT}?${params.toString()}`, interactive);
    // code 在 query：?code=...（implicit 才在 fragment）
    const url = new URL(redirect);
    const err = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (err || !code) {
      throw new AppError('DRIVE_AUTH_FAILED', err ?? 'no authorization code in redirect');
    }

    const res = await this.#tokenRequest({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    if (res.error || !res.access_token) {
      throw new AppError(
        'DRIVE_AUTH_FAILED',
        `code exchange failed: ${res.error ?? 'no access_token'}${res.error_description ? ` (${res.error_description})` : ''}`,
      );
    }
    if (res.refresh_token) {
      await saveSecret(DRIVE_REFRESH_TOKEN_SECRET, res.refresh_token);
      log.info('refresh token acquired and stored (encrypted)');
    }
    await this.#cacheToken(res.access_token, res.expires_in ?? 3600, res.scope);
    log.info('code flow token acquired');
    return res.access_token;
  }

  // ---------- Implicit Flow（無 secret，向後相容） ----------

  async #implicitFlow(clientId: string, interactive: boolean): Promise<string> {
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'token',
      redirect_uri: chrome.identity.getRedirectURL(),
      scope: DRIVE_SCOPES.join(' '),
    });
    const redirect = await this.#launch(`${AUTH_ENDPOINT}?${params.toString()}`, interactive);
    // token 在 fragment：#access_token=...&expires_in=...
    const frag = new URLSearchParams(redirect.split('#')[1] ?? '');
    const token = frag.get('access_token');
    const expiresIn = Number(frag.get('expires_in') ?? 3600);
    if (!token) {
      throw new AppError('DRIVE_AUTH_FAILED', frag.get('error') ?? 'no access_token in redirect');
    }
    await this.#cacheToken(token, expiresIn, frag.get('scope') ?? undefined);
    log.info('implicit flow token acquired');
    return token;
  }

  // ---------- 共用底層 ----------

  #launch(url: string, interactive: boolean): Promise<string> {
    return new Promise((resolve, reject) => {
      try {
        chrome.identity.launchWebAuthFlow({ url, interactive }, (redirect) => {
          const err = chrome.runtime.lastError;
          if (err || !redirect) {
            reject(new AppError('DRIVE_AUTH_FAILED', err?.message ?? 'auth flow cancelled'));
          } else {
            resolve(redirect);
          }
        });
      } catch (e) {
        reject(new AppError('DRIVE_AUTH_FAILED', e instanceof Error ? e.message : String(e)));
      }
    });
  }

  /**
   * token endpoint 請求。網路層錯誤 throw；OAuth 協定錯誤（invalid_grant 等）
   * 隨 JSON 回傳，由呼叫端分流處理。
   */
  async #tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TOKEN_REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body).toString(),
        signal: ctrl.signal,
      });
      // 4xx 也帶 JSON error body（invalid_grant…），統一 parse 後由呼叫端判斷
      return (await res.json()) as TokenResponse;
    } catch (e) {
      throw new AppError(
        'DRIVE_AUTH_FAILED',
        e instanceof DOMException && e.name === 'AbortError'
          ? 'token request timed out'
          : `token request failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async #cacheToken(token: string, expiresIn: number, scope?: string): Promise<void> {
    const cached: CachedToken = { token, expiresAt: Date.now() + (expiresIn - EXPIRY_MARGIN_S) * 1000 };
    if (scope) cached.scope = scope;
    await chrome.storage.session.set({ [TOKEN_CACHE_KEY]: cached }).catch(() => {});
  }

  async #readCache(): Promise<string | null> {
    return (await this.#readEntry())?.token ?? null;
  }

  /** 未過期的快取項目；過期、不存在或 session storage 不可用都回 null */
  async #readEntry(): Promise<CachedToken | null> {
    try {
      const res = await chrome.storage.session.get(TOKEN_CACHE_KEY);
      const cached = res[TOKEN_CACHE_KEY] as CachedToken | undefined;
      if (cached?.token && cached.expiresAt > Date.now()) return cached;
    } catch {
      /* session storage 不可用：直接走 flow */
    }
    return null;
  }

  #wrap(e: unknown): AppError {
    return e instanceof AppError ? e : new AppError('DRIVE_AUTH_FAILED', String(e));
  }
}
