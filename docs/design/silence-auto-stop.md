# 分頁靜音自動結束錄影（SILENCE_TIMEOUT）

> 狀態：已定案，實作於 1.6.0
> 決策來源：2026-08-27 設計訪談（本文件為訪談結論的整理，含被否決的方案與否決理由）

## 1. 需求

錄影中若偵測不到聲音，累積滿 5 分鐘就自動結束錄影並存檔，避免使用者忘記按停止而
產生大量無用檔案、佔用 OPFS 暫存與雲端空間。

判定對象是**分頁音訊**，不是麥克風——使用者的麥克風可能一直有環境音，拿它當主要
依據等於這個功能永遠不會觸發。

## 2. 名詞

| 名詞 | 定義 |
| --- | --- |
| 可用訊號源 | `AudioPipeline` 中 channel 存在、`targetGain > 0`、且 track 仍為 `live` 的音訊來源 |
| 靜音樣本 | 一次 500 ms 的取樣，其 RMS 電平低於 `SILENCE.threshold` |
| 累積靜音 | 連續靜音樣本累積的錄製時間；一有非靜音樣本立即歸零 |
| 寬限期 | 錄製開始後的一段時間，取樣照做但一律不累積 |

## 3. 定案的行為

### 3.1 判定

- 取樣頻率 500 ms，來源是 `AudioPipeline` 既有的 `AnalyserNode`（時域 RMS）。
  不新建 `AudioContext`、不新建 buffer、不用 `AudioWorklet`。
- 門檻 `SILENCE.threshold = 0.02`（`getLevels()` 的 0~1 刻度）。訂在這個值是為了
  蓋過視訊會議分頁常見的底噪——底噪不是數位零，門檻訂太低會導致永遠不觸發。
- 累積是**連續**的：任何一次取樣超過門檻就歸零重算。
- 寬限期 `SILENCE.graceMs = 5 分鐘`。使用者「先按錄影、再進會議室」的情境下，
  開頭沒人講話是正常的。最快自動結束時間＝寬限 5 分鐘 ＋ 靜音 5 分鐘 ＝ 10 分鐘。

### 3.2 訊號源退化鏈（每次取樣現場重算）

```
分頁可用    ──► 用分頁電平
   │ 否
麥克風可用  ──► 用麥克風電平
   │ 否
無可用訊號源 ──► 累積歸零，本功能等同停用
```

「可用」的定義只有一條：**channel 存在、targetGain > 0、track 還是 live**。
因此以下情況全部自動涵蓋，不需要任何特例分支：

| 情況 | 結果 |
| --- | --- |
| 分頁沒有 audio track（`TAB_AUDIO_MISSING`）| `attachTab` 不建 channel → 退麥克風 |
| 使用者關掉分頁音訊開關 | `attachTab(recordEnabled=false)` 令 gain=0 → 退麥克風 |
| 使用者把分頁音量滑桿拉到 0 | gain=0 → 退麥克風（與「關掉開關」行為一致） |
| 麥克風錄製中被拔除 | `detachMic()` 移除 channel → 無源 → 歸零，不會誤停 |
| 開錄時 `MIC_FAILED` | 麥克風 channel 從未建立 → 無源 |
| 分頁音訊與麥克風都關 | 無源 → 功能停用 |
| 音軌中途死掉（channel 還在）| `track.readyState !== 'live'` → 退下一個來源 |

「現場重算」是關鍵：來源若在開錄時決定一次，錄到一半拔麥克風就會變成永久假靜音，
5 分鐘後誤停。

### 3.2.1 「量不到」不等於「沒聲音」

三種情況會讓 analyser 讀到零，但都**不是**靜音，一律回報 `hasSource: false`：

1. `AudioContext` 不在 `running`（suspended / closed / 已 dispose）
2. `getByteTimeDomainData` 拋錯（`#levelOf` 回傳 `null` 而不是吞成 0）
3. 來源 track 已經不是 `live`

把這三種當成靜音，等於「偵測本身壞掉時就砍掉使用者的錄影」——這是本功能最糟的
失效模式，因此三道全部擋在 `getDetectionSample()` 裡。音量條那邊仍把讀不到當 0
顯示（`getLevels()` 的 `?? 0`），視覺上沒有差別。

### 3.3 電平讀在 gain 之後（刻意）

`AnalyserNode` 接在 `source → gain → analyser` 之後，因此讀到的是**實際會寫進檔案
的音量**。使用者把音量調到 0.05，錄出來的檔案本來就近乎無聲，判為靜音是正確的。

曾評估把 analyser 改接到 gain 之前（`source → analyser`），已否決：那會讓音量條在
滑桿拉到 0 時仍持續跳動，改變既有 UI 行為，換來的正確性在「gain=0 視同無訊號源」
這條規則下已經拿到了。

### 3.4 暫停

`pause()` 期間不累積、`resume()` 歸零。

實作上不需要額外旗標：`SilenceWatcher` 吃的時鐘是 `RecordingSession.#elapsedMs()`，
它本來就會在暫停期間凍結，delta 自然為 0。`resume()` 額外呼叫一次 `reset()`
（使用者剛動過手 ＝ 人在）。

### 3.5 觸發後

走既有的 `RecordingSession.stop('SILENCE_TIMEOUT')`，與 `TAB_CLOSED` 完全同一條
流程。`background.onFinalized` 不看 `autoStopReason`，因此匯出、`.meta.json`
sidecar、Google Drive 直傳、AI Desktop 轉錄回流、「最近錄製」全部照跑，
**不需要任何額外程式碼**。

### 3.6 使用者感知

- **計時期間不通知**。不發 `chrome.notifications`、不出橫幅、不改 badge。
- **結束時**才留訊息：沿用既有 `lastError` 通道 → popup 常駐橫幅 ＋ 「知道了」。
- 橫幅樣式：`SILENCE_TIMEOUT`、`TAB_CLOSED`、`MEETING_ENDED` 歸類為
  `AUTO_STOP_CODES`，套黃色 `.banner warn` 而非紅色 `.banner error`——三者都是
  「預期內的自動存檔」，不是錯誤。這順帶修正了 `TAB_CLOSED` 一直用紅色的既有問題。
  新增自動停止原因時，只要把碼加進 `AUTO_STOP_CODES` 並補 `err_<CODE>` 文案。
- badge：`applyAlertBadge()` 的 `attention` 條件加入 `lastError !== null`，
  idle 時亮黃色 `!`，按「知道了」後自動熄。popup 關著時這是唯一的視覺訊號。
- 說明 Hover：錄製中畫面的計時器旁放一個資訊點（既有 `{@render help()}` 樣板），
  說明「分頁靜音滿 5 分鐘會自動結束並存檔」。

被否決的載體：

- **toast**（`App.svelte` 既有的 2.4 秒提示）：有 `toastArmed` 閘門，popup 關著時
  錄影結束、事後再開 popup 不會響——而自動結束時 popup 幾乎必然是關的，訊息會
  直接遺失。且 toast 沒有「知道了」按鈕。
- **`chrome.notifications`**：需求明確不要計時期間的通知；結束時的通知也判定為過度打擾。

### 3.7 不可設定

固定 5 分鐘、預設開啟、**不提供設定項**。因此 `AppSettings` schema 不動、不需要
v5 遷移。

所有政策常數集中在 `src/shared/silence.ts`（零 import、零副作用，三個 context 都能
安全引用）。UI 文案不寫死數字，而是用 `{0}`／`{1}` 從同一份常數帶入——改常數不會
留下說謊的翻譯。日後要開放成設定，只需把這個模組改成從 settings 讀，
`SilenceWatcher` 吃的是建構參數，本身不用改。

## 4. 架構

```
offscreen
└─ RecordingSession
   ├─ AudioPipeline.getDetectionSample()   ← 退化鏈在這裡（它才知道 channel 狀態）
   └─ SilenceWatcher.update(elapsedMs, level, hasSource) → true = 該停了
                                            ↑ 純邏輯：門檻／累積／寬限／latch
```

責任切分：

- **`AudioPipeline`**：只回答「現在該看哪個來源、它的電平多少」。它是唯一知道
  channel 生死與 gain 的人。
- **`SilenceWatcher`**：純邏輯，零 import、不碰 DOM、不碰 chrome API、不讀時鐘
  （時間由外部注入）。可以用 `node` 直接跑。
- **`RecordingSession`**：接線與生命週期，把兩者串起來並在 `#startTimers` /
  `#stopTimers` 一起生滅。

偵測放 offscreen 而非 background：analyser 在 offscreen，既有的自動停止路徑
（`TAB_CLOSED` / `OPFS_QUOTA`）也在 offscreen。若放 background，得每秒跨 context
傳電平，純浪費。

### 4.1 容錯

- 取樣整段包在 `try/catch`：偵測本身出錯只記 log，絕不影響錄影。
- delta 夾在 `SILENCE.maxStepMs`（2 秒）以內：系統休眠或 timer 被延遲造成的
  巨大時間跳躍不會一次灌爆累積值，累積量始終貼近實際觀測到的樣本。
- 觸發後 latch（`#fired`）：只回報一次，不會重複呼叫 `stop()`。
  （`stop()` 本身也是冪等的，這是第二道保險。）

### 4.2 記憶體與 CPU

新增成本：一個 500 ms 的 `setInterval`、每次讀 128 bytes 的既有 buffer（不重新配置）、
`SilenceWatcher` 一個物件約 6 個 number 欄位。無新 `AudioContext`、無新 buffer、
無新 MediaStream。

## 5. 動到的檔案

| 檔案 | 改動 |
| --- | --- |
| `src/core/audio/SilenceWatcher.ts` | 新增，純邏輯 |
| `src/shared/silence.ts` | 新增，政策常數單一事實來源 |
| `scripts/silence-watcher.selfcheck.mjs` | 新增，零依賴自我檢查 |
| `src/core/audio/AudioPipeline.ts` | Channel 記 `targetGain`；新增 `getDetectionSample()` |
| `src/core/session/RecordingSession.ts` | 接線 watcher、`resume()` 歸零 |
| `src/shared/errors.ts` | `ErrCode` 加 `SILENCE_TIMEOUT`；匯出 `AUTO_STOP_CODES` |
| `src/shared/locales/*.ts`（8 語系）| `err_SILENCE_TIMEOUT`、`silenceHint` |
| `src/entrypoints/popup/App.svelte` | 橫幅黃／紅分流；錄製中資訊點 |
| `src/entrypoints/background.ts` | `applyAlertBadge` 認 `lastError`；`ackError` 後刷 badge |
| `src/shared/i18n.ts` | `errorMessage(code, ...args)` 支援參數替換 |
| `scripts/selfcheck.mjs` | 純邏輯／設定值／i18n 完整性的零依賴檢查 |

`src/messaging/protocol.ts`、`src/shared/settings.ts`、`RecordingStats`、
`SessionSnapshot` 全部**不動**。

## 6. 驗證

不引入測試框架（專案目前零測試依賴，為一個 40 行類別裝 vitest 不划算）。

```bash
npm run selfcheck
```

零依賴、純 `assert`，Node 22.6+ 直接跑（原生 TypeScript type stripping）。
涵蓋三類靠型別檢查抓不到的東西：

1. `SilenceWatcher` 分支邏輯：門檻判定、連續累積與歸零、寬限期、無訊號源、
   暫停凍結、resume 歸零、delta 夾制、時鐘倒退、NaN 電平、觸發後 latch。
2. 出貨設定值本身的合理性，含「文案分鐘數必須與常數一致」。
3. i18n 完整性：每個 `AUTO_STOP_CODES` 的碼在 8 個語系都要有文案，且佔位符
   數量一致。缺譯原本是靜默 fallback 成英文，不檢查永遠不會有人發現。

被匯入的模組（`SilenceWatcher` / `silence` / `errors` / 8 個語系檔）刻意都只有
type-only import，Node 的 strip-only 模式才載得動——`AppError` 因此不用
constructor parameter property。

型別與既有流程另以 `npm run compile`（svelte-check）把關。

### 6.1 已知限制

- 沒有實際載進 Chrome 跑過完整的 10 分鐘流程。要人工驗證時把
  `src/shared/silence.ts` 的兩個 `5 * MIN` 暫時改成 `10_000`，10 秒＋10 秒即可觸發
  整條路徑（selfcheck 的設定合理性檢查允許這個值）。
- 電平讀在 gain 之後，因此使用者把音量調到極低（例如 0.05）時，門檻等效被放大。
  這是刻意的（見 §3.3），但若日後把 analyser 改接到 gain 之前，門檻需重新校準。

## 7. 待議（本次不做）

- 開放為設定項（`silenceStopMin`，0 = 關閉）——需 settings schema v5 遷移。
- 靜音累積期間在 popup 顯示倒數——需 `RecordingStats` 加 `silenceMs` 欄位。
- 自動剪掉尾端那段靜音——需後製，超出目前錄製管線的職責。
