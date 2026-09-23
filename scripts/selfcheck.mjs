/**
 * 專案自我檢查。零依賴、不進 build。
 *
 *   npm run selfcheck
 *
 * 涵蓋靠型別檢查抓不到的事：
 *   1. SilenceWatcher 的分支邏輯（門檻／累積／寬限／退化／latch）
 *   2. 出貨的靜音設定值本身合不合理，以及文案分鐘數有沒有跟常數脫節
 *   3. 自動停止錯誤碼的 8 語系翻譯有沒有缺（缺譯是靜默 fallback 成英文，
 *      不檢查就永遠不會有人發現）
 *   4. Drive 歸檔資料夾瀏覽器的規則（能不能選／路徑怎麼顯示／錯誤分流／scope 判定）
 *   5. 說明氣泡的定位永遠不超出 popup
 *   6. 會議提醒 popup 的交接規則（旗標只對同一分頁、有效期內有效）
 *   7. 麥克風測試的啟用規則（使用者沒點就絕對不開麥克風）與音量電平換算
 *   8. 麥克風裝置狀態三態（沒有裝置 vs 沒有授權 vs 已授權）
 *
 * Node 22.6+ 可直接匯入 .ts（原生 type stripping），所以不需要測試框架或
 * transpiler——被匯入的模組刻意都只有 type-only import。
 */
import assert from 'node:assert/strict';
import { SilenceWatcher } from '../src/core/audio/SilenceWatcher.ts';
import {
  captureModeOf,
  hasAnySource,
  isAudioOnly,
  isSilentVideo,
  needsTabStream,
} from '../src/core/session/captureMode.ts';
import { SILENCE, SILENCE_GRACE_MIN, SILENCE_TIMEOUT_MIN } from '../src/shared/silence.ts';
import { AUTO_STOP_CODES } from '../src/shared/errors.ts';
import { en } from '../src/shared/locales/en.ts';
import { zhTW } from '../src/shared/locales/zh_TW.ts';
import { zhCN } from '../src/shared/locales/zh_CN.ts';
import { ja } from '../src/shared/locales/ja.ts';
import { ko } from '../src/shared/locales/ko.ts';
import { es } from '../src/shared/locales/es.ts';
import { ru } from '../src/shared/locales/ru.ts';
import { ptBR } from '../src/shared/locales/pt_BR.ts';
import {
  LIST_SHARED_DRIVES,
  canCreate,
  canSelect,
  cacheKey,
  crumbFromEntry,
  crumbFromResolved,
  driveErrorCode,
  entriesFromFiles,
  entryFromDrive,
  entryFromFile,
  entryFromShortcutTarget,
  escapeQueryValue,
  hasFullDriveScope,
  myDriveRootCrumb,
  pathLabel,
} from '../src/core/storage/drive/driveEntries.ts';
import { placeTip, TIP_MARGIN } from '../src/entrypoints/popup/components/tipPlacement.ts';
import { DRIVE_SCOPES } from '../drive.config.ts';
import { REMINDER_TTL_MS, reminderApplies } from '../src/shared/meetingReminder.ts';
import { wantsMicPreview } from '../src/entrypoints/popup/micPreview.ts';
import { LEVEL_FFT_SIZE, LEVEL_SCALE, rmsLevel, readLevel } from '../src/core/audio/levelMeter.ts';
import { micDeviceState } from '../src/core/audio/micDevices.ts';

const LOCALES = { en, zhTW, zhCN, ja, ko, es, ru, ptBR };

const OPTS = { timeoutMs: 5000, graceMs: 2000, threshold: 0.02, maxStepMs: 2000 };
const STEP = 500;

/** 從 elapsed=from 起，每 STEP 餵一次取樣直到 to；回傳第一次觸發的 elapsed（沒觸發為 null） */
function feed(w, from, to, level, hasSource = true) {
  for (let t = from; t <= to; t += STEP) {
    if (w.update(t, level, hasSource)) return t;
  }
  return null;
}

/** 一段時間被歸給「結束時的那次取樣」，所以中途歸零後的觸發點容許一個取樣間隔誤差 */
function assertNear(actual, expected, msg) {
  assert.ok(
    actual !== null && Math.abs(actual - expected) <= STEP,
    `${msg}（實際 ${actual}，預期 ${expected} ±${STEP}）`,
  );
}

// 1) 寬限期內全靜音也不觸發
{
  const w = new SilenceWatcher(OPTS);
  assert.equal(feed(w, 0, OPTS.graceMs - STEP, 0), null, '寬限期內不該觸發');
  assert.equal(w.silentMs, 0, '寬限期內不該累積');
}

// 2) 寬限期結束後，連續靜音滿 timeoutMs 觸發，且只觸發一次
{
  const w = new SilenceWatcher(OPTS);
  const at = feed(w, 0, 60_000, 0);
  assert.equal(at, OPTS.graceMs + OPTS.timeoutMs, '應在寬限期後再滿 timeout 時觸發');
  assert.equal(w.fired, true);
  assert.equal(feed(w, 60_500, 90_000, 0), null, 'latch 後不該再觸發');
}

// 3) 中途有聲音就歸零，重新累積
{
  const w = new SilenceWatcher(OPTS);
  feed(w, 0, 4000, 0); // 寬限期後已累積 2000ms
  assert.ok(w.silentMs > 0, '應已累積');
  w.update(4500, 0.5, true); // 一次有聲音
  assert.equal(w.silentMs, 0, '有聲音應立即歸零');
  assertNear(feed(w, 5000, 60_000, 0), 5000 + OPTS.timeoutMs, '應從歸零處重新計算');
}

// 4) 電平剛好等於門檻不算靜音（門檻是「低於」）
{
  const w = new SilenceWatcher(OPTS);
  assert.equal(feed(w, 0, 60_000, OPTS.threshold), null, '等於門檻不該算靜音');
}

// 5) 無訊號源 → 功能等同停用
{
  const w = new SilenceWatcher(OPTS);
  assert.equal(feed(w, 0, 60_000, 0, false), null, '無訊號源不該觸發');
  assert.equal(w.silentMs, 0);
}

// 6) 訊號源中途消失（例如麥克風被拔）→ 累積歸零，不誤停
{
  const w = new SilenceWatcher(OPTS);
  feed(w, 0, 5000, 0);
  assert.ok(w.silentMs > 0);
  w.update(5500, 0, false);
  assert.equal(w.silentMs, 0, '訊號源消失應歸零');
}

// 7) 暫停（elapsed 凍結）不累積；resume 後 reset 從頭算
{
  const w = new SilenceWatcher(OPTS);
  feed(w, 0, 4000, 0);
  const before = w.silentMs;
  for (let i = 0; i < 20; i++) w.update(4000, 0, true); // elapsed 凍結 = 暫停中
  assert.equal(w.silentMs, before, '暫停期間不該累積');
  w.reset();
  assert.equal(w.silentMs, 0, 'resume 應歸零');
}

// 8) 時間跳躍（休眠）被 maxStepMs 夾住，不會一次灌滿
{
  const w = new SilenceWatcher(OPTS);
  w.update(OPTS.graceMs, 0, true);
  const fired = w.update(OPTS.graceMs + 3_600_000, 0, true); // 跳一小時
  assert.equal(fired, false, '單次時間跳躍不該直接觸發');
  assert.equal(w.silentMs, OPTS.maxStepMs, 'delta 應被夾在 maxStepMs');
}

// 9) 時鐘倒退不該產生負累積
{
  const w = new SilenceWatcher(OPTS);
  feed(w, 0, 5000, 0);
  const before = w.silentMs;
  w.update(3000, 0, true); // elapsed 倒退
  assert.ok(w.silentMs >= before, '時鐘倒退不該扣掉累積');
}

// 10) NaN 電平視為有聲音（寧可不停，也不要誤停）
{
  const w = new SilenceWatcher(OPTS);
  assert.equal(feed(w, 0, 60_000, Number.NaN), null, 'NaN 不該被判為靜音');
}

// 11) 實際出貨的設定值本身要合理，且 UI 文案用的分鐘數要跟常數對得起來
{
  const { timeoutMs, graceMs, threshold, maxStepMs, sampleIntervalMs } = SILENCE;
  assert.ok(timeoutMs > 0, 'timeoutMs 必須為正');
  assert.ok(graceMs >= 0, 'graceMs 不可為負');
  assert.ok(threshold > 0 && threshold < 1, 'threshold 必須落在 0~1 之間');
  assert.ok(sampleIntervalMs > 0 && sampleIntervalMs <= maxStepMs, '取樣間隔必須為正且不超過 maxStepMs');
  assert.ok(timeoutMs >= sampleIntervalMs * 10, 'timeout 至少要涵蓋 10 次取樣，否則單次抖動就會觸發');
  assert.equal(SILENCE_TIMEOUT_MIN, Math.round(timeoutMs / 60_000), '文案分鐘數與 timeoutMs 不一致');
  assert.equal(SILENCE_GRACE_MIN, Math.round(graceMs / 60_000), '文案分鐘數與 graceMs 不一致');
}

// 12) 每個自動停止錯誤碼在 8 個語系都要有文案，且佔位符數量要一致
{
  for (const code of AUTO_STOP_CODES) {
    const key = `err_${code}`;
    const base = en[key];
    assert.ok(base, `en 缺少 ${key}`);
    const wanted = new Set(base.match(/\{\d+\}/g) ?? []);
    for (const [name, dict] of Object.entries(LOCALES)) {
      const text = dict[key];
      assert.ok(text, `${name} 缺少 ${key}（會靜默 fallback 成英文）`);
      const got = new Set(text.match(/\{\d+\}/g) ?? []);
      assert.deepEqual(got, wanted, `${name}.${key} 的佔位符與 en 不一致`);
    }
  }
}

// 13) 靜音說明 Hover 的文案同樣不能缺譯
{
  const wanted = new Set(en.silenceHint.match(/\{\d+\}/g) ?? []);
  for (const [name, dict] of Object.entries(LOCALES)) {
    assert.ok(dict.silenceHint, `${name} 缺少 silenceHint`);
    const got = new Set(dict.silenceHint.match(/\{\d+\}/g) ?? []);
    assert.deepEqual(got, wanted, `${name}.silenceHint 的佔位符與 en 不一致`);
  }
}

// 14) 三個來源開關的完整真值表。
//     這組判定同時決定「按鈕能不能按」「要不要取 streamId」「輸出 .mp4 還是 .m4a」，
//     一格錯掉就是錄不起來或錄出空檔案，所以八種組合全部釘死。
{
  const S = (video, tabAudio, mic) => ({
    video: { enabled: video },
    tabAudio: { enabled: tabAudio, gain: 1 },
    mic: { enabled: mic, gain: 1, deviceId: null, processing: 'meeting' },
  });

  //          影像   分頁音訊  麥克風   mode         純音訊  需要分頁串流  可開錄  無聲影片
  const TABLE = [
    [true,  true,  true,  'video',    false, true,  true,  false],
    [true,  true,  false, 'video',    false, true,  true,  false],
    [true,  false, true,  'video',    false, true,  true,  false],
    [true,  false, false, 'video',    false, true,  true,  true ],
    [false, true,  true,  'audio',    true,  true,  true,  false],
    [false, true,  false, 'audio',    true,  true,  true,  false],
    [false, false, true,  'mic-only', true,  false, true,  false],
    [false, false, false, 'none',     false, false, false, false],
  ];

  for (const [v, ta, m, mode, audioOnly, needsTab, canRec, silentVid] of TABLE) {
    const s = S(v, ta, m);
    const at = `[影像=${v} 分頁音訊=${ta} 麥克風=${m}]`;
    assert.equal(captureModeOf(s), mode, `${at} captureModeOf`);
    assert.equal(isAudioOnly(s), audioOnly, `${at} isAudioOnly`);
    assert.equal(needsTabStream(s), needsTab, `${at} needsTabStream`);
    assert.equal(hasAnySource(s), canRec, `${at} hasAnySource`);
    assert.equal(isSilentVideo(s), silentVid, `${at} isSilentVideo`);
  }

  // 不變式：不能同時「不需要分頁串流」又「不是純音訊」——那代表要錄影卻不擷取分頁
  for (const [v, ta, m] of TABLE) {
    const s = S(v, ta, m);
    if (!hasAnySource(s)) continue;
    assert.ok(needsTabStream(s) || isAudioOnly(s), '無分頁串流的錄影組合不該存在');
  }
}

// 15) 1.7.0 新增的文案不能缺譯，且佔位符要與 en 一致。
//     savedToast 特別重要：少了 {0} 不會報錯，只會讓 toast 靜默不顯示檔名。
{
  const KEYS = ['videoLabel', 'audioOnlyBadge', 'noSourceWarn', 'audioTipVideo', 'savedToast', 'audioTitle'];
  for (const key of KEYS) {
    const base = en[key];
    assert.ok(base, `en 缺少 ${key}`);
    const wanted = new Set(base.match(/\{\d+\}/g) ?? []);
    for (const [name, dict] of Object.entries(LOCALES)) {
      const text = dict[key];
      assert.ok(text, `${name} 缺少 ${key}（會靜默 fallback 成英文）`);
      const got = new Set(text.match(/\{\d+\}/g) ?? []);
      assert.deepEqual(got, wanted, `${name}.${key} 的佔位符與 en 不一致`);
    }
  }
  assert.ok(en.savedToast.includes('{0}'), 'savedToast 必須帶 {0}，否則 toast 不會顯示檔名');
}

// 16) Drive 歸檔資料夾：哪些東西能當目的地、能不能選、路徑怎麼顯示。
//     這些規則同時餵給 background（整理 API 回應）與 popup（瀏覽器），錯一格就是
//     「選得到但傳不上去」或「路徑顯示成檔案其實不在的地方」。
{
  const FOLDER = 'application/vnd.google-apps.folder';
  const SHORTCUT = 'application/vnd.google-apps.shortcut';

  // 資料夾：canAddChildren 原樣帶出；Drive 沒回 capabilities 時是 null（未知，不是 false）
  assert.deepEqual(entryFromFile({ id: 'f', name: 'A', mimeType: FOLDER, capabilities: { canAddChildren: false } }), {
    id: 'f', name: 'A', kind: 'folder', driveId: null, canAddChildren: false,
  });
  assert.equal(entryFromFile({ id: 'f', name: 'A', mimeType: FOLDER }).canAddChildren, null);
  // 指向資料夾的捷徑：權限一律未知（捷徑本身的 capabilities 不是目標的）
  assert.deepEqual(
    entryFromFile({ id: 's', name: 'S', mimeType: SHORTCUT, capabilities: { canAddChildren: true }, shortcutDetails: { targetId: 't', targetMimeType: FOLDER } }),
    { id: 's', name: 'S', kind: 'shortcut', driveId: null, canAddChildren: null, targetId: 't' },
  );
  // 不能當目的地：指向檔案的捷徑、垃圾桶、一般檔案、缺 id
  assert.equal(entryFromFile({ id: 's', mimeType: SHORTCUT, shortcutDetails: { targetId: 't', targetMimeType: 'application/pdf' } }), null);
  assert.equal(entryFromFile({ id: 'f', mimeType: FOLDER, trashed: true }), null);
  assert.equal(entryFromFile({ id: 'x', mimeType: 'video/mp4' }), null);
  assert.equal(entryFromFile({ mimeType: FOLDER }), null);
  assert.equal(entriesFromFiles(undefined).length, 0);
  assert.equal(entriesFromFiles([{ id: 'a', mimeType: FOLDER }, { id: 'b', mimeType: 'text/plain' }]).length, 1);
  // 共用雲端硬碟：根節點 id＝drive id
  assert.deepEqual(entryFromDrive({ id: 'd1', name: 'D', capabilities: { canAddChildren: true } }), {
    id: 'd1', name: 'D', kind: 'drive', driveId: 'd1', canAddChildren: true,
  });
  // 捷徑解析：目標要是未刪除的資料夾，解析後一律當 folder
  assert.equal(entryFromShortcutTarget({ id: 't', mimeType: FOLDER, trashed: true }), null);
  assert.equal(entryFromShortcutTarget({ id: 't', mimeType: 'application/pdf' }), null);
  assert.equal(entryFromShortcutTarget({ id: 't', name: 'T', mimeType: FOLDER, driveId: 'd1' }).kind, 'folder');

  // 能不能選／建：只有真實資料夾，且沒被明確標為無寫入權限（null 不擋）
  const home = { kind: 'home' };
  const list = { kind: 'list', list: LIST_SHARED_DRIVES };
  const my = myDriveRootCrumb('我的雲端硬碟');
  const folder = (id, name, extra = {}) => ({ kind: 'folder', id, name, driveId: null, canAddChildren: true, resetsPath: false, ...extra });
  assert.equal(canSelect(home), false, '首頁不能選');
  assert.equal(canSelect(list), false, '清單層不能選');
  assert.equal(canSelect(undefined), false);
  assert.equal(canSelect(my), true, '我的雲端硬碟根可以選');
  assert.equal(canSelect(folder('a', 'A', { canAddChildren: false })), false, '無寫入權限不能選');
  assert.equal(canSelect(folder('a', 'A', { canAddChildren: null })), true, '權限未知不擋');
  assert.equal(canCreate(list), false, '清單層不能建');

  // 顯示路徑：我的雲端硬碟根不列名稱；resetsPath 從該格重算
  assert.equal(pathLabel([home, my], '我的雲端硬碟'), '我的雲端硬碟', '選根目錄時顯示根的名稱');
  assert.equal(pathLabel([home, my, folder('p', '專案'), folder('y', '2026')], 'MD'), '專案 / 2026');
  const drive = entryFromDrive({ id: 'd1', name: '行銷部' });
  const driveCrumb = crumbFromEntry(drive, list);
  assert.equal(driveCrumb.resetsPath, true, '共用雲端硬碟根重算路徑');
  assert.equal(pathLabel([home, list, driveCrumb, folder('m', '素材')], 'MD'), '行銷部 / 素材');
  // 從「專案」裡的捷徑進到別處：檔案不在「專案」底下，路徑不能寫「專案 / 素材」
  const target = crumbFromResolved({ id: 't', name: '素材', kind: 'folder', driveId: 'd1', canAddChildren: true });
  assert.equal(pathLabel([home, my, folder('p', '專案'), target], 'MD'), '素材');
  assert.equal(crumbFromEntry(entryFromFile({ id: 'w', name: 'W', mimeType: FOLDER }), { kind: 'list', list: 'shared-with-me' }).resetsPath, true, '與我共用清單裡的資料夾重算路徑');
  assert.notEqual(cacheKey(folder('a', 'A')), cacheKey(folder('a', 'A', { driveId: 'd1' })), '不同磁碟的快取 key 不能撞');

  // 錯誤分流：403 不能一律叫人重新連線
  assert.equal(driveErrorCode(401, ''), 'DRIVE_AUTH_FAILED');
  assert.equal(driveErrorCode(403, 'insufficientPermissions'), 'DRIVE_AUTH_FAILED');
  assert.equal(driveErrorCode(403, 'userRateLimitExceeded'), 'UNKNOWN', '限流重連沒用');
  assert.equal(driveErrorCode(403, 'insufficientFilePermissions'), 'DRIVE_TARGET_UNAVAILABLE');
  assert.equal(driveErrorCode(404, 'notFound'), 'DRIVE_TARGET_UNAVAILABLE');
  assert.equal(driveErrorCode(500, ''), 'UNKNOWN');
  assert.equal(escapeQueryValue("a'b\\c"), "a\\'b\\\\c", '單引號與反斜線都要跳脫');

  // scope 判定：drive.file／drive.readonly 都不夠
  const FULL = 'https://www.googleapis.com/auth/drive';
  assert.equal(hasFullDriveScope(`${FULL}.file`), false);
  assert.equal(hasFullDriveScope(`${FULL}.readonly openid`), false);
  assert.equal(hasFullDriveScope(`openid ${FULL} email`), true);
  assert.equal(hasFullDriveScope(''), false);
  // 1.7.0 的回歸：出貨的 scope 被退回 drive.file，資料夾瀏覽只看得到自己建立的資料夾
  assert.ok(DRIVE_SCOPES.some(hasFullDriveScope), 'drive.config.ts 的 DRIVE_SCOPES 必須是完整 drive（見 docs/design/drive-folder-browser.md）');
}

// 17) 說明氣泡定位：任何錨點位置、任何氣泡尺寸，都不能超出 popup。
//     舊版「靠右」的氣泡放在窄標籤旁會往左超出畫面，這裡把整個 popup 掃一遍。
{
  const viewport = { width: 400, height: 600 };
  const at = (left, top) => ({ left, top, right: left + 12, bottom: top + 12 });

  assert.deepEqual(placeTip({ anchor: at(40, 100), bubble: { width: 200, height: 40 }, viewport }), { x: 40, y: 118, above: false });
  assert.deepEqual(placeTip({ anchor: at(380, 100), bubble: { width: 250, height: 40 }, viewport }), { x: 400 - 250 - 8, y: 118, above: false }, '右邊放不下往左收');
  assert.deepEqual(placeTip({ anchor: at(40, 570), bubble: { width: 200, height: 60 }, viewport }), { x: 40, y: 570 - 6 - 60, above: true }, '底部翻到上方');
  assert.equal(placeTip({ anchor: at(40, 100), bubble: { width: 200, height: 590 }, viewport }).y, TIP_MARGIN, '上下都放不下貼頂');
  assert.equal(placeTip({ anchor: at(40, -40), bubble: { width: 200, height: 40 }, viewport }), null, '錨點捲出視窗就收起');
  assert.equal(placeTip({ anchor: at(10, 100), bubble: { width: 500, height: 40 }, viewport }).x, TIP_MARGIN, '比視窗寬時不跑到負座標');

  let cases = 0;
  for (let left = 0; left <= 388; left += 12) {
    for (let top = 0; top <= 588; top += 24) {
      for (const [w, h] of [[80, 30], [250, 60], [250, 200], [384, 120]]) {
        const p = placeTip({ anchor: at(left, top), bubble: { width: w, height: h }, viewport });
        assert.ok(p, `錨點在視窗內不該收起（${left},${top}）`);
        assert.ok(p.x >= TIP_MARGIN && p.x + w <= viewport.width - TIP_MARGIN, `水平超出（錨點 ${left},${top} 氣泡 ${w}×${h} → x=${p.x}）`);
        assert.ok(p.y >= TIP_MARGIN && p.y + h <= viewport.height - TIP_MARGIN, `垂直超出（錨點 ${left},${top} 氣泡 ${w}×${h} → y=${p.y}）`);
        cases++;
      }
    }
  }
  assert.ok(cases > 3000);
}

// 18) Drive 瀏覽器與新錯誤碼的文案不能缺譯，佔位符要與 en 一致
{
  const KEYS = [
    'driveFolderHint', 'driveDefaultFolder', 'driveRootMy', 'driveRootShared', 'driveRootSharedWithMe',
    'driveBrowseClose', 'driveUp', 'driveRefresh', 'driveSelectHere', 'drivePickFolderFirst', 'driveSelectedMark',
    'driveCantSelectList', 'driveNoWrite', 'driveNoWriteHint', 'driveShortcut', 'driveShortcutHint', 'driveEmpty',
    'driveLoadMore', 'driveUseDefault', 'driveCantCreateHere', 'driveOpenHint', 'driveCreateHint', 'driveReauthorize',
    'err_DRIVE_TARGET_UNAVAILABLE', 'err_DRIVE_SCOPE_UPGRADE',
  ];
  for (const key of KEYS) {
    const base = en[key];
    assert.ok(base, `en 缺少 ${key}`);
    const wanted = new Set(base.match(/\{\d+\}/g) ?? []);
    for (const [name, dict] of Object.entries(LOCALES)) {
      const text = dict[key];
      assert.ok(text, `${name} 缺少 ${key}（會靜默 fallback 成英文）`);
      const got = new Set(text.match(/\{\d+\}/g) ?? []);
      assert.deepEqual(got, wanted, `${name}.${key} 的佔位符與 en 不一致`);
    }
  }
  assert.ok(en.driveFolderHint.includes('{0}') && en.driveDefaultFolder.includes('{0}'), '預設資料夾名稱要帶進文案');
}

// 19) 會議提醒 popup 的交接規則。
//     旗標判斷太寬的後果很具體：使用者自己點圖示打開的 popup 也被當成提醒模式，錄不了影。
{
  const now = 1_000_000;
  assert.equal(reminderApplies({ tabId: 7, at: now - 500 }, 7, now), true, '同分頁、有效期內 → 提醒模式');
  assert.equal(reminderApplies({ tabId: 7, at: now - 500 }, 8, now), false, '別的分頁不適用');
  assert.equal(reminderApplies({ tabId: 7, at: now - REMINDER_TTL_MS - 1 }, 7, now), false, '過期（openPopup 沒開成功）不適用');
  assert.equal(reminderApplies({ tabId: 7, at: now - REMINDER_TTL_MS }, 7, now), true, '剛好到期仍有效');
  assert.equal(reminderApplies({ tabId: 7, at: now + 5000 }, 7, now), false, '時鐘倒退視為無效');
  assert.equal(reminderApplies(undefined, 7, now), false);
  assert.equal(reminderApplies(null, 7, now), false);
  assert.equal(reminderApplies({ tabId: '7', at: now }, 7, now), false, '型別不符不適用');
  assert.equal(reminderApplies({ tabId: 7, at: now }, undefined, now), false, '拿不到目前分頁不適用');

  const KEYS = ['reminderTitle', 'reminderStep', 'reminderWhy', 'promptHint', 'notifMsg', 'notifTitle'];
  for (const key of KEYS) {
    const base = en[key];
    assert.ok(base, `en 缺少 ${key}`);
    const wanted = new Set(base.match(/\{\d+\}/g) ?? []);
    for (const [name, dict] of Object.entries(LOCALES)) {
      const text = dict[key];
      assert.ok(text, `${name} 缺少 ${key}（會靜默 fallback 成英文）`);
      const got = new Set(text.match(/\{\d+\}/g) ?? []);
      assert.deepEqual(got, wanted, `${name}.${key} 的佔位符與 en 不一致`);
      if (key !== 'reminderTitle' && key !== 'reminderWhy' && key !== 'notifTitle') {
        assert.ok(text.includes('BSOS Record'), `${name}.${key} 要寫出圖示名稱 BSOS Record，使用者才找得到要點哪個`);
      }
    }
  }
  assert.ok(en.notifMsg.includes('{0}'), 'notifMsg 必須帶 {0}（會議分頁標題）');
}

// 20) 麥克風測試的啟用規則。
//     放寬的後果很具體：使用者只是打開 popup，macOS 的 Continuity Microphone（iPhone）
//     就會跳出收音提示——明明還沒開始錄影。
{
  const on = {
    requested: true,
    view: 'main',
    canEditConfig: true,
    micEnabled: true,
    micGranted: true,
  };
  assert.equal(wantsMicPreview(on), true, '使用者點了、主畫面、已勾選且已授權 → 開預覽');
  assert.equal(wantsMicPreview({ ...on, requested: false }), false, '使用者沒點就絕對不開麥克風');
  assert.equal(wantsMicPreview({ ...on, view: 'settings' }), false, '設定頁看不到音量 → 釋放麥克風');
  assert.equal(wantsMicPreview({ ...on, view: 'reminder' }), false, '會議提醒 popup 不開麥克風');
  assert.equal(wantsMicPreview({ ...on, canEditConfig: false }), false, '錄製中由錄製管線提供音量');
  assert.equal(wantsMicPreview({ ...on, micEnabled: false }), false, '沒勾選麥克風就不開');
  assert.equal(wantsMicPreview({ ...on, micGranted: false }), false, '未授權不開（改走授權引導）');
}

// 21) 麥克風測試的說明文字：缺譯會靜默 fallback 成英文，使用者看不懂那個圖示能點。
{
  const KEYS = ['micTestTip', 'micTestStop', 'micTestNeedsMic', 'micTestFailed', 'audioTipMicTest'];
  for (const [name, dict] of Object.entries(LOCALES)) {
    for (const key of KEYS) {
      assert.ok(dict[key], `${name} 缺少 ${key}（麥克風測試的說明文字）`);
    }
  }
}

// 22) 音量電平換算。錄製管線、分頁預覽、麥克風測試共用這一份；
//     算錯的後果是音量條與靜音偵測一起失準，而且三個畫面還會各錯各的。
{
  const flat = (v) => new Uint8Array(LEVEL_FFT_SIZE).fill(v);
  assert.equal(rmsLevel(flat(128)), 0, '全部落在中線 = 無聲');
  assert.equal(rmsLevel(flat(255)), 1, '接近滿刻度要夾在 1，不能溢出');
  assert.equal(rmsLevel(flat(0)), 1, '反向滿刻度同樣夾在 1');
  assert.equal(rmsLevel(new Uint8Array(0)), 0, '空 buffer 不能算出 NaN');
  // 定值偏移的 RMS 就是偏移量本身，所以放大倍率可以直接驗
  const offset = 12 / 128;
  assert.ok(
    Math.abs(rmsLevel(flat(140)) - offset * LEVEL_SCALE) < 1e-12,
    `固定偏移應等於 RMS x ${LEVEL_SCALE}`,
  );
  assert.ok(rmsLevel(flat(140)) > rmsLevel(flat(132)), '訊號越大電平越高');

  // readLevel 的 null 語意：讀不到 ≠ 讀到 0（靜音偵測靠這個分辨，誤判會停掉錄影）
  assert.equal(readLevel(null), null, '沒有 probe = 讀不到');
  assert.equal(readLevel(undefined), null, 'probe 還沒建好 = 讀不到');
  const throwing = {
    analyser: {
      getByteTimeDomainData() {
        throw new Error('context closed');
      },
    },
    buf: flat(128),
  };
  assert.equal(readLevel(throwing), null, 'analyser 拋錯 = 讀不到，不是 0');
  const working = {
    analyser: { getByteTimeDomainData(buf) { buf.fill(128); } },
    buf: flat(255),
  };
  assert.equal(readLevel(working), 0, '讀得到就回實際電平');
}


// 23) 麥克風裝置狀態。混為一談的後果：一台沒有麥克風的電腦看到「授權麥克風」按鈕，
//     按下去授權完回來還是一樣，因為缺的不是權限而是裝置。
{
  const dev = (over) => ({ kind: 'audioinput', deviceId: 'x', label: '', groupId: 'g', ...over });

  assert.equal(micDeviceState([]).access, 'none', '完全沒有裝置 = none');
  assert.equal(
    micDeviceState([{ kind: 'videoinput', deviceId: 'c', label: 'Cam', groupId: 'g' }]).access,
    'none',
    '只有攝影機也算沒有麥克風',
  );
  assert.equal(
    micDeviceState([dev({ deviceId: '', label: '' })]).access,
    'blocked',
    '有裝置但讀不到名稱 = 未授權（Chrome 未授權時 id 與 label 都是空的）',
  );

  const granted = micDeviceState([
    dev({ deviceId: 'default', label: '預設 - 內建麥克風', groupId: 'g1' }),
    dev({ deviceId: 'communications', label: '通訊 - 內建麥克風', groupId: 'g1' }),
    dev({ deviceId: 'a1', label: '內建麥克風', groupId: 'g1' }),
    dev({ deviceId: 'b1', label: 'USB 麥克風', groupId: 'g2' }),
    dev({ deviceId: 'b2', label: 'USB 麥克風', groupId: 'g2' }),
  ]);
  assert.equal(granted.access, 'granted', '讀得到名稱 = 已授權');
  assert.deepEqual(
    granted.devices.map((d) => d.deviceId),
    ['a1', 'b1'],
    'OS 別名與同一實體裝置的重複都要濾掉',
  );

  // 只有 OS 別名但讀得到名稱：仍然是已授權（下拉會退成「預設裝置」一項）
  const aliasOnly = micDeviceState([dev({ deviceId: 'default', label: '預設 - 麥克風' })]);
  assert.equal(aliasOnly.access, 'granted', '只有預設別名也是已授權，不該叫使用者再去授權');
  assert.deepEqual(aliasOnly.devices, [], '別名不進下拉');

  assert.deepEqual(micDeviceState([dev({ deviceId: '', label: '' })]).devices, [], '未授權不列裝置');
}

// 24) 麥克風狀態與編碼器自救的說明文字：缺譯會靜默 fallback 成英文。
{
  const KEYS = ['micNoDevice', 'recorderErrorHint', 'switchToWebm'];
  for (const [name, dict] of Object.entries(LOCALES)) {
    for (const key of KEYS) {
      assert.ok(dict[key], `${name} 缺少 ${key}`);
    }
  }
}


console.log(`selfcheck: 24/24 passed (${AUTO_STOP_CODES.length} auto-stop codes x ${Object.keys(LOCALES).length} locales)`);
