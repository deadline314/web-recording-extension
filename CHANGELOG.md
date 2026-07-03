# Changelog

> 版號規則：每次功能更新 bump minor（1.x.0）、修 bug bump patch（1.1.x）。
> **每次改動都必須同步更新 `package.json` 版號與本檔**——manifest 版號取自
> package.json，這是使用者分辨「裝到的是哪一版」的唯一依據。

## 1.3.0 — 2026-07-02

popup「會議歸檔」設定區資訊架構重整（使用者回饋：機制開關太多，
得自己把 uploadToDrive × driveAuthEnabled × aiDesktop.enabled 組合成意圖）：

### Changed
- **目的地優先（destination-first façade）**：設定區不再暴露機制開關矩陣，
  改為「錄影存到哪」三選一 segmented control（本機｜Google Drive｜AI Desktop），
  與首次設定精靈步驟①同一語言。selector 只是 façade——選中值由既有開關
  derived（`aiDesktop.enabled` 優先 → `uploadToDrive` → 本機）、切換即落盤，
  底層 settings schema 完全不動；精靈與設定區共用同一條寫入路徑
  （`applyArchiveDest`），精靈完成後 selector 自動反映選擇。
- **條件顯示**：本機→只剩「歸檔子資料夾」；Google Drive→Google 連線狀態行
  （已連線顯示帳號＋狀態燈、過期原地一鍵重連；未連線原地「連結」按鈕；
  完全沒有 client 時原地貼 OAuth Client ID——重用精靈步驟②的
  `wizardSaveClientIdAndConnect` 加密儲存＋互動授權路徑）＋子資料夾；
  AI Desktop→連線狀態行＋既有三步連線卡（網址＋測試 → 資料夾下拉／新建 →
  已連結摘要）。沒選到的目的地欄位一律不渲染。
- **進階合併**：原「歸檔進階選項」與「Drive 連線（進階）」兩個收合區合併成
  單一收合區（預設收合）：.meta.json、存檔後開啟 Drive 資料夾、手動
  Google Drive 資料夾連結（0/50，拖放流程完整保留）、自訂 OAuth Client ID
  （已連線後換 client／Google Cloud 專案用）。
- 「啟用會議歸檔」總開關保留最上方，行為不變；無成段說明，解釋一律走
  既有 `?` info hover。

### Added
- 新 i18n key（8 語系補齊）：`destWhereTitle`、`destSegLocal`、`destSegDrive`、
  `destSegAi`、`customClientIdTitle`、`customClientIdHint`。

### Removed
- 未再引用的 i18n key（全語系同步刪除）：`uploadShort`、`uploadToggle`、
  `driveConnected`、`aiDesktopToggle`、`aiDesktopDest`、`driveAdvTitle`、
  `driveEnableToggle`、`driveEnableHint`（末兩者由 `customClientIdTitle`／
  `customClientIdHint` 取代）。

### Compatibility
- settings schema、訊息協定、上傳／補上傳／sidecar 行為皆不變；
  純 UI 重排＋新增 derived selector。

## 1.2.0 — 2026-07-02

UX 精修（使用者回饋逐項處理）：

### Changed
- **UI 全面去 emoji**：8 語系與 popup 模板中的使用者可見字串移除
  ⏳✅❌⚠💡🎙️☁⏺⏸▶■🤖💻📁 等符號，改純文字；狀態一律交給既有的
  CSS 狀態燈與 `?` info icon。（送往 AI Desktop 的行事曆事件命名不受影響；
  水豚主題的 🐾／🦫 裝飾為主題視覺語言，保留。）
- **錄影倒數預設關閉**（settings schema v1 → v2）：新安裝 `countdownSec = 0`；
  既有安裝一次性遷移——僅「仍等於舊預設 3 秒」者改為 0，選過 0／5 秒的不動，
  遷移後立即回寫 `schemaVersion: 2` 作為旗標，日後使用者主動再開不會被覆蓋。
- **精靈步驟②「連結 Google」原地完成**：無內建 OAuth client 時不再顯示
  「去進階區貼 Client ID」的死文字——步驟②內直接提供 Client ID 輸入框
  （走既有 `drive/setClientId` 加密儲存路徑）＋「連結 Google 帳戶」按鈕，
  存成功即互動授權、成功自動進步驟③；失敗訊息原地顯示。
  「哪裡拿 Client ID」改為 `?` hover（指向 SETUP-DRIVE.md）。
- **說明文字改 hover**：快捷鍵說明從進階設定的常駐段落改為錄影中
  暫停／停止按鈕與預估容量行的 hover；結果卡「已排入補上傳」文字精簡。
- **流程精簡**：精靈選完目的地時若 Google 已連線，直接跳到步驟③（省一次點擊）。

### Removed
- 未再引用的 i18n key（8 語系同步刪除）：`tagsPh`、`driveNotConfigured`、
  `wizNeedClientId`（由新 key `wizClientIdHelp` 取代）。

## 1.1.0 — 2026-07-02

Milestone 1「打開就敢按」（design/improve_calendar_extension/DESIGN.md §2–§3）：

### Added
- **檔案級補上傳佇列 `uploadQueue`**：Drive 上傳失敗不再只留本機檔——持久化佇列
  ＋OPFS 暫存保留，SW 啟動／每 10 分鐘 alarm／popup 開啟／重新連線成功時自動補
  上傳，成功後照常走 ingest 回呼並清理暫存。錄影永不功虧一簣。
- **連線狀態常駐化**：background 維護 Drive／AI Desktop 連線狀態快取
  （chrome.storage.session）＋事件驅動與 15 分鐘週期刷新＋`status/update` broadcast；
  popup 只讀快取，開啟即知狀態、零等待。
- **Toolbar 黃點 badge**：需要人工介入（Google 連線過期／有待補上傳）才顯示 `!`，
  平時無標記；錄影中 REC badge 優先。
- **錄影前 pre-flight**：按下錄影時背景靜默驗 token，失敗顯示非阻斷「一鍵重新連線」
  提示——絕不阻止錄影開始。
- **Popup 資訊架構**：主按鈕下「目的地一行摘要＋狀態燈」（本機／Drive／AI Desktop・KB）；
  佇列非空顯示「⏳ N 部錄影待補上傳」；首次使用 3 步設定精靈（可跳過＝存本機）；
  進階選項（自訂 OAuth、sidecar 等）預設收合。
- 新訊息型別：`status/get`、`queue/status`、`queue/drain`；`RecordingResult.uploadQueued`。
- i18n：8 語系新增目的地摘要／精靈／佇列相關字串。

### Compatibility
- 純增量：設定 schema 未變、既有訊息協定不變、錄影與歸檔主流程行為不變。

## 1.0.1 及更早
- 見 git 歷史（本檔自 1.1.0 起建立）。
