/**
 * Drive 資料夾瀏覽器的資料模型與規則（純函式，無 chrome.* / fetch 相依）。
 *
 * 為什麼獨立一支檔案：「哪些東西能當歸檔目的地」「目前這層能不能選／能不能建」
 * 「選下去要顯示成什麼路徑」這三個判斷，background（整理 API 回應）與 popup
 * （瀏覽器 UI）都需要。寫在元件裡測不到，寫兩份會漂移。
 *
 * 沒有任何 import：`npm run selfcheck` 用 Node 原生 type stripping 直接載入本檔測試。
 *
 * 設計依據：docs/design/drive-folder-browser.md。
 */

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

/** 瀏覽器最上層的兩個「清單層」：不是資料夾，沒有 id 可存，不能選也不能建 */
export const LIST_SHARED_DRIVES = 'shared-drives';
export const LIST_SHARED_WITH_ME = 'shared-with-me';
export type ListId = typeof LIST_SHARED_DRIVES | typeof LIST_SHARED_WITH_ME;

/** 我的雲端硬碟的根節點 id（Drive API 的保留別名） */
export const MY_DRIVE_ROOT = 'root';

export type DriveEntryKind = 'folder' | 'shortcut' | 'drive';

/** 清單裡的一列 */
export interface DriveEntry {
  id: string;
  name: string;
  kind: DriveEntryKind;
  /** 所在共用雲端硬碟 id；我的雲端硬碟與「與我共用」為 null */
  driveId: string | null;
  /** 寫入權限；null＝尚未得知（捷徑在解析前拿不到目標的權限） */
  canAddChildren: boolean | null;
  /** 只有 shortcut 有：指向的資料夾 id */
  targetId?: string;
}

/** 分頁回應 */
export interface DriveEntryPage {
  entries: DriveEntry[];
  nextPageToken: string | null;
}

/** Drive API files 資源裡我們會讀的欄位（其餘忽略） */
export interface ApiFile {
  id?: string;
  name?: string;
  mimeType?: string;
  driveId?: string;
  trashed?: boolean;
  capabilities?: { canAddChildren?: boolean };
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
}

/** Drive API drives 資源（共用雲端硬碟）裡我們會讀的欄位 */
export interface ApiDrive {
  id?: string;
  name?: string;
  capabilities?: { canAddChildren?: boolean };
}

/**
 * files 資源 → 清單列。不能當歸檔目的地的回 null：
 * 缺 id、已在垃圾桶、不是資料夾、或是指向**檔案**的捷徑。
 */
export function entryFromFile(f: ApiFile): DriveEntry | null {
  if (!f.id || f.trashed) return null;
  const name = f.name ?? '';
  const driveId = f.driveId ?? null;
  if (f.mimeType === FOLDER_MIME) {
    return { id: f.id, name, kind: 'folder', driveId, canAddChildren: f.capabilities?.canAddChildren ?? null };
  }
  if (f.mimeType === SHORTCUT_MIME) {
    const target = f.shortcutDetails;
    if (!target?.targetId || target.targetMimeType !== FOLDER_MIME) return null;
    // 捷徑本身的 capabilities 是「捷徑檔」的權限，不是目標資料夾的——解析前一律未知
    return { id: f.id, name, kind: 'shortcut', driveId, canAddChildren: null, targetId: target.targetId };
  }
  return null;
}

/** drives 資源 → 清單列。共用雲端硬碟的根節點 id 就是 drive id */
export function entryFromDrive(d: ApiDrive): DriveEntry | null {
  if (!d.id) return null;
  return {
    id: d.id,
    name: d.name ?? '',
    kind: 'drive',
    driveId: d.id,
    canAddChildren: d.capabilities?.canAddChildren ?? null,
  };
}

/** 批次正規化並濾掉不合格的項目 */
export function entriesFromFiles(files: readonly ApiFile[] | undefined): DriveEntry[] {
  const out: DriveEntry[] = [];
  for (const f of files ?? []) {
    const e = entryFromFile(f);
    if (e) out.push(e);
  }
  return out;
}

/**
 * 捷徑解析結果 → 清單列（目標必須是未刪除的資料夾，否則回 null）。
 * 解析後 kind 一律是 folder：之後瀏覽、建立、上傳都只認真實資料夾。
 */
export function entryFromShortcutTarget(f: ApiFile): DriveEntry | null {
  if (!f.id || f.trashed || f.mimeType !== FOLDER_MIME) return null;
  return {
    id: f.id,
    name: f.name ?? '',
    kind: 'folder',
    driveId: f.driveId ?? null,
    canAddChildren: f.capabilities?.canAddChildren ?? null,
  };
}

// ---------- 瀏覽器位置（麵包屑） ----------

/**
 * 麵包屑的一格。
 * - home：最上層（三個入口），不打網路
 * - list：共用雲端硬碟清單／與我共用清單，要打網路但不是資料夾
 * - folder：真實資料夾（含我的雲端硬碟根、共用雲端硬碟根）
 */
export type Crumb =
  | { kind: 'home' }
  | { kind: 'list'; list: ListId }
  | {
      kind: 'folder';
      id: string;
      name: string;
      driveId: string | null;
      canAddChildren: boolean | null;
      /**
       * 顯示路徑從這一格重新開始算。用在「祖先鏈不是這一格真正的祖先」的地方：
       * 我的雲端硬碟根、共用雲端硬碟根、與我共用的最上層資料夾、捷徑解析後的目標。
       * 例：從「專案」裡的捷徑進到共用雲端硬碟的「素材」，檔案其實不在「專案」底下，
       * 路徑寫「專案 / 素材」是假的；從這格重算只寫「素材」才是真的。
       */
      resetsPath: boolean;
      /** 我的雲端硬碟根：不列入路徑名稱（「Google Drive / 我的雲端硬碟 / 專案」是贅字） */
      isMyDriveRoot?: boolean;
    };

export type FolderCrumb = Extract<Crumb, { kind: 'folder' }>;

/** 目前這層能不能「選擇」：只有真實資料夾，且沒有被明確標示為無寫入權限 */
export function canSelect(c: Crumb | undefined): c is FolderCrumb {
  // 未知（null）不擋：Drive 偶爾不回 capabilities，真的沒權限時上傳會失敗並排入補上傳
  return !!c && c.kind === 'folder' && c.canAddChildren !== false;
}

/** 目前這層能不能「建立資料夾」：規則與選擇相同（需要一個可寫的真實父層） */
export function canCreate(c: Crumb | undefined): c is FolderCrumb {
  return canSelect(c);
}

/**
 * 選下去要存進 `archive.driveFolderName` 的顯示路徑。
 *
 * 規則：從最後一個 resetsPath 的格子開始，把 folder 格的名稱用「 / 」串起來；
 * 我的雲端硬碟根本身不列入名稱。若選的就是我的雲端硬碟根（名稱全空），回 myDriveName。
 */
export function pathLabel(stack: readonly Crumb[], myDriveName: string): string {
  let start = 0;
  for (let i = stack.length - 1; i >= 0; i--) {
    const c = stack[i]!;
    if (c.kind === 'folder' && c.resetsPath) {
      start = i;
      break;
    }
  }
  const names: string[] = [];
  for (const c of stack.slice(start)) {
    if (c.kind === 'folder' && !c.isMyDriveRoot && c.name) names.push(c.name);
  }
  return names.length ? names.join(' / ') : myDriveName;
}

/** 清單快取的 key：同一個資料夾 id 在不同共用雲端硬碟不會撞（實務上 id 全域唯一，保險起見帶上） */
export function cacheKey(c: Crumb): string {
  if (c.kind === 'home') return 'home';
  if (c.kind === 'list') return `list:${c.list}`;
  return `folder:${c.driveId ?? ''}:${c.id}`;
}

/** 某一列進入後會變成哪一格（捷徑要先解析，這裡不處理，見 crumbFromResolved） */
export function crumbFromEntry(e: DriveEntry, parent: Crumb | undefined): FolderCrumb {
  const fromList = parent?.kind === 'list';
  return {
    kind: 'folder',
    id: e.id,
    name: e.name,
    driveId: e.driveId,
    canAddChildren: e.canAddChildren,
    // 共用雲端硬碟根、與我共用清單裡的最上層資料夾：祖先不在瀏覽路徑上
    resetsPath: e.kind === 'drive' || fromList,
  };
}

/** 捷徑解析後的目標 → 格子（一律重算路徑，理由見 Crumb.resetsPath） */
export function crumbFromResolved(target: DriveEntry): FolderCrumb {
  return {
    kind: 'folder',
    id: target.id,
    name: target.name,
    driveId: target.driveId,
    canAddChildren: target.canAddChildren,
    resetsPath: true,
  };
}

/** 我的雲端硬碟根的格子（永遠可寫） */
export function myDriveRootCrumb(name: string): FolderCrumb {
  return { kind: 'folder', id: MY_DRIVE_ROOT, name, driveId: null, canAddChildren: true, resetsPath: true, isMyDriveRoot: true };
}

/**
 * Drive 錯誤回應 → 使用者能行動的錯誤碼。
 *
 * 403 不能一律當「授權失敗」：Drive 同一個狀態碼也用在配額限流與檔案層級無權限。
 * 全部叫使用者「重新連線」，限流時重連毫無作用，無權限時更是找錯方向。
 * - 401、403 insufficientPermissions/authError：token 或 scope 問題 → 重新連線
 * - 403 *RateLimitExceeded：暫時性，不引導重連
 * - 403 其他（insufficientFilePermissions…）、404：這個資料夾看不到或沒權限
 */
export function driveErrorCode(
  status: number,
  reason: string,
): 'DRIVE_AUTH_FAILED' | 'DRIVE_TARGET_UNAVAILABLE' | 'UNKNOWN' {
  if (status === 401 || (status === 403 && /^(insufficientPermissions|authError)$/.test(reason))) return 'DRIVE_AUTH_FAILED';
  if (status === 403 && /RateLimitExceeded$/i.test(reason)) return 'UNKNOWN';
  if (status === 403 || status === 404) return 'DRIVE_TARGET_UNAVAILABLE';
  return 'UNKNOWN';
}

/** Drive 查詢字串裡的單引號與反斜線跳脫（id 雖然只有 [A-Za-z0-9_-]，外部輸入一律跳脫） */
export function escapeQueryValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** 完整 Drive 權限。瀏覽使用者自己的資料夾、捷徑與共用雲端硬碟都需要它 */
export const FULL_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

/**
 * 授權結果的 scope 字串（空白分隔）是否包含完整 Drive 權限。
 *
 * 1.7.0 誤把 scope 退回 `drive.file` 出貨：那段期間連結的帳號，refresh token 只帶
 * `drive.file`，而續期不會自動升級 scope。這種 token 列資料夾不會報錯，只會「安靜地」
 * 只列出本擴充功能建立過的資料夾——使用者會以為自己的資料夾不見了。所以瀏覽前先比對，
 * 不足就明說並引導重新授權一次。
 */
export function hasFullDriveScope(scope: string): boolean {
  return scope.split(/\s+/).includes(FULL_DRIVE_SCOPE);
}
