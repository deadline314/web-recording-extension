/**
 * 專案自我檢查。零依賴、不進 build。
 *
 *   npm run selfcheck
 *
 * 涵蓋三件靠型別檢查抓不到的事：
 *   1. SilenceWatcher 的分支邏輯（門檻／累積／寬限／退化／latch）
 *   2. 出貨的靜音設定值本身合不合理，以及文案分鐘數有沒有跟常數脫節
 *   3. 自動停止錯誤碼的 8 語系翻譯有沒有缺（缺譯是靜默 fallback 成英文，
 *      不檢查就永遠不會有人發現）
 *
 * Node 22.6+ 可直接匯入 .ts（原生 type stripping），所以不需要測試框架或
 * transpiler——被匯入的模組刻意都只有 type-only import。
 */
import assert from 'node:assert/strict';
import { SilenceWatcher } from '../src/core/audio/SilenceWatcher.ts';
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

console.log(`selfcheck: 13/13 passed (${AUTO_STOP_CODES.length} auto-stop codes x ${Object.keys(LOCALES).length} locales)`);
