# Changelog

> 版號規則：每次功能更新 bump minor（1.x.0）、修 bug bump patch（1.1.x）。
> **每次改動都必須同步更新 `package.json` 版號與本檔**——manifest 版號取自
> package.json，這是使用者分辨「裝到的是哪一版」的唯一依據。

## 1.7.2 — 2026-09-18

修掉「只是打開 popup，麥克風就被開起來」的問題。macOS 使用者把 iPhone 當麥克風
（Continuity Microphone）時，這會讓 iPhone 跳出收音提示——明明還沒開始錄影。

> **設定完全相容**：schema 仍為 v4、不觸發任何遷移，不新增任何 manifest 權限。
> 錄製流程、錄出來的檔案、分頁音量預覽都不變。

設計與驗證紀錄見 `docs/design/mic-standby-preview.md`、`docs/design/recorder-error-recovery.md`。

### 修正

- **待機時不再自動開啟麥克風**。原本 popup 一開就會開麥克風做音量預覽，只為了讓「麥克風」
  那一列的小圖示在有聲音時變綠；現在改成使用者點了才開。勾選「麥克風」本身也不會開啟裝置。
  - 「麥克風」右側的麥克風圖示變成按鈕：點一下開始測試音量、再點一下停止並釋放麥克風。
    hover 未啟動時說明「只有測試時才會開啟麥克風」，啟動後說明「停止測試並釋放麥克風」；
    音訊卡的 ⓘ 也多一行引導。
  - 按鈕有 hover 底色、按下時整顆維持主色底，跟旁邊唯讀的分頁音量圖示區分得開。
    測試中圖示轉為主色（還沒出聲也看得出正在測試），偵測到聲音時照舊轉綠。
  - 進設定頁、取消勾選麥克風、開始錄影都會立刻釋放麥克風；回到主畫面會自動接回測試，
    方便「測試 → 換裝置 → 再測試」。關掉 popup 重開一律從關閉開始。
  - 測試打不開或中途斷掉（未授權、裝置被拔掉、被其他程式佔用）會收掉測試、按鈕彈回，
    並在該列說明原因，不會停在「測試中」卻什麼都沒發生。
  - 麥克風未勾選或未授權時按鈕停用，維持原本的「授權麥克風」引導。
- 按下「開始錄製此分頁」時仍會開啟麥克風（那時候確實在錄音），行為不變；
  開錄前會先把測試用的麥克風還回去，不會兩邊同時持有。
- **沒有麥克風的電腦不再被當成「未授權」**。原本兩種情況讀到的裝置清單長得一樣，
  結果是一台沒有接麥克風的電腦會看到「授權麥克風」按鈕，按下去授權完回來還是一樣。
  現在主畫面與設定頁都改成說明「找不到麥克風。接上裝置後重新開啟本視窗」，不再給沒用的按鈕；
  有裝置但未授權時維持原本的授權引導。
- **編碼器錯誤多了一條自救路徑**。錯誤訊息底下會說明「這通常跟錄製裝置與選用的格式有關」，
  旁邊一顆「改用 WebM 錄」，按下去直接換格式並存檔，不必自己去設定頁翻；
  已經在用 WebM 時不顯示。錯誤記錄也會帶上當下實際使用的格式，之後回報查得到。
  救回來的片段照舊出現在「未匯出的錄影」。這個錯誤的根因目前重現不出來，尚未處理。

### 內部

- 音量電平取樣集中成一份（錄製管線、分頁待機預覽、麥克風測試原本各有一份相同的
  analyser + RMS 計算）。同一個聲音在不同畫面顯示的音量從此保證一致，
  「讀不到」與「真的沒聲音」的區分也只剩一處實作——靜音自動停止靠它分辨。

## 1.7.1 — 2026-09-15

「歸檔資料夾」可以選到子資料夾、捷徑、共用雲端硬碟與「與我共用」的資料夾（與 BSOS Clip
同一套互動）；會議提醒改為自動彈出簡潔的 popup；並修掉設定頁說明氣泡超出畫面、滑鼠放上去就消失的問題。

> **設定完全相容**：schema 仍為 v4、不觸發任何遷移。已設定的 Client ID／Client Secret、
> 已選的 Google Drive 歸檔資料夾、AI Desktop 網址與資料夾、儲存位置、語言與主題全部原封不動。
> 選定資料夾時只寫入 `driveFolderId` 與 `driveFolderName` 兩個欄位。不新增任何 manifest 權限。

設計與驗證紀錄見 `docs/design/drive-folder-browser.md`、`docs/design/meeting-reminder-popup.md`。

### 新增

- **Drive 歸檔資料夾瀏覽器**（設定 → 連線設定 → Google Drive → 歸檔資料夾）。取代原本只列
  根目錄的下拉：
  - 三個入口：我的雲端硬碟／共用雲端硬碟／與我共用；點資料夾進入下一層，麵包屑可跳回任一層。
  - 按「選擇「名稱」」選定目前這一層；主畫面顯示完整路徑，例如「Google Drive / 專案 / 2026 / 週會」。
  - 捷徑進入時解析成它指向的資料夾，錄影存進目標資料夾；目標已不存在時在該列說明原因。
  - 沒有寫入權限的資料夾標示「無寫入權限」，可以往下瀏覽但不能選也不能建，hover 說明原因。
  - 「建立」在目前這一層建立資料夾並直接選用（同名既有則沿用）。
  - 已選資料夾時可「改用預設資料夾」，回到 `BSOS Record/<專案>` 路徑模式。
  - 每層一頁 100 筆、可「載入更多」；同一次開啟內回到走過的層不重打網路。
- 未選資料夾時，觸發鈕直接寫出預設位置「BSOS Record（預設）」，而不是「— 請選擇 —」。
- **會議提醒改為自動彈出 popup**。偵測到會議頁、而且瀏覽器在前景時，直接彈出只有「你正在會議中」＋
  「點擊右上角 BSOS Record 圖示開始錄影」的簡潔畫面（ⓘ 說明原因）；點工具列圖示就換成一般 popup，照常錄影。
  - 提醒 popup 刻意沒有錄影按鈕：Chrome 只允許使用者親自點擊擴充功能圖示（或快捷鍵、右鍵選單）後才能擷取
    分頁，自動打開的 popup、網頁內按鈕、側邊欄、獨立視窗都不行（Chrome 152 實測，含對照組）。
  - 會議頁在背景分頁、瀏覽器不在前景、或 Chrome 沒把 popup 開出來時，改發原本的系統通知；點通知回到分頁後
    同樣以提醒畫面打開 popup。系統通知與設定頁「會議錄影提醒」說明的文案同步更新（8 語系）。
- 新錯誤碼 `DRIVE_TARGET_UNAVAILABLE`（資料夾不存在或沒有權限）、`DRIVE_SCOPE_UPGRADE`
  （需要重新授權），8 語系。

### 修正

- **Drive 權限退回 `drive.file` 的回歸（1.7.0）**。1.5.0 起應為完整 `drive` scope，1.7.0 的
  `drive.config.ts` 被舊內容覆蓋而退回 `drive.file` 出貨，資料夾清單只列得出本擴充功能建立過的
  資料夾。1.7.1 還原完整 scope。1.7.0 期間連結的帳號續期時不會自動升級 scope：瀏覽資料夾時
  會顯示原因與「重新授權 Google」，按一次即可（取消不影響既有授權，上傳照常運作）。
- **說明氣泡超出畫面**。1.7.0 實測 30 個氣泡有 8 個往左超出 popup（Client ID、Client Secret、
  歸檔資料夾、AI Desktop 網址、會議錄影提醒、畫質、格式，最多超出 195px）。改為依實際空間定位：
  右邊放不下往左收、下方放不下翻到上方。8 語系共 240 個氣泡實測全部在畫面內。
- **說明氣泡滑鼠放上去就消失**。熱區從 12×12 放大到 24×24（版面不變），離開後 150ms 才收起；
  氣泡不再撐高 popup，popup 不會因為氣泡出現而跳動把 ⓘ 移走。捲動時氣泡跟著圖示移動。
- 上傳、建立資料夾都帶 `supportsAllDrives=true`：歸檔資料夾在共用雲端硬碟裡時才傳得上去。
- 建立資料夾失敗不再一律顯示「Drive 上傳失敗」，依原因顯示（沒有權限、需要重新連線…）。
- 名稱含反斜線的資料夾不再每次都重建一個同名資料夾（查詢時改為正確跳脫）。

### 內部

- `core/storage/drive/driveEntries.ts`：資料夾瀏覽的規則（能不能選／能不能建／顯示路徑／錯誤分流／
  scope 判定）收斂成純函式，background 與 popup 共用。
- `DriveAuth` 記錄 token 的授權 scope；新增 `grantedScope()`、`reauthorize()`。
- popup 新增 `components/InfoTip.svelte`、`components/tipPlacement.ts`、
  `components/DriveFolderBrowser.svelte`；移除 `drive/listFolders` 訊息與 `createRootFolder`。
- 新增 `shared/meetingReminder.ts`：會議提醒 background → popup 的一次性 session 旗標（10 秒 TTL）。
  不用 `action.setPopup` 換 popup 網址，避免 service worker 中途被回收時分頁卡在提醒模式、錄不了影。
- `selfcheck` 補四組檢查（15 → 19）：資料夾規則與 `DRIVE_SCOPES` 必須是完整 drive、
  氣泡定位掃過整個 popup 3,000+ 組位置、新文案 8 語系缺譯與佔位符一致性、會議提醒旗標的適用規則。
- 隱私權政策（`PRIVACY.md`、`site/privacy.html`）與 `SETUP-DRIVE.md` 改為實際使用的 `drive` scope
  （原文自 1.5.0 起即與實際不符）。

## 1.7.0 — 2026-08-31

新增「分頁影像」開關：三個擷取來源（分頁影像／分頁音訊／麥克風）現在都可以獨立
取消。關閉分頁影像即進入純音訊模式，輸出 `.m4a`（AAC）而不是無畫面的影片檔。

> **設定完全相容**：schema 仍為 v4。新增的 `recording.video` 欄位由既有的預設值合併
> 自動補上 `true`，不觸發任何遷移——升級後行為與升級前完全一致，麥克風預設也維持
> 關閉，不會擅自打開任何人的麥克風。

設計訪談紀錄見 `docs/design/audio-only-recording.md`（含被否決的方案與否決理由）。

### 新增

- **分頁影像開關**。取消勾選＝只錄聲音。主畫面該列右側唯讀顯示目前的「畫質／格式」，
  關閉時改顯示「純音訊 · M4A」，不必進設定頁就知道會錄出什麼。
- **純音訊輸出 `.m4a`**（`audio/mp4` + AAC）。不支援時自動退回 `audio/webm`（Opus）。
  位元率降為 96 kbps 立體聲——錄影時音訊是配角，純音訊時檔案體積就是全部。
  維持立體聲而非單聲道：關掉畫面錄一個分頁的音樂也是正當用途。
- **純麥克風模式**（分頁影像與分頁音訊都關）完全跳過 `chrome.tabCapture`，
  連帶不需要分頁擷取權限，受限頁面（`chrome://`）也錄得起來。
- **存檔完成 toast 顯示檔名**（過長以 ellipsis 截斷，hover 看完整檔名）。
  錄影與純音訊共用同一套文案——副檔名本身就說明了它是什麼。
- 三個來源全部取消時「開始錄製」直接 disabled。無聲影片還算個檔案，空檔案不是；
  影像開著但兩個音訊都關的無聲影片，仍維持既有的「按兩次確認」。

### 修正

- **`audio/mp4` 的時長修補**。`MediaRecorder` 的音訊輸出同樣是 fragmented MP4
  （`moov` 內 duration 為 0），但修補的呼叫點原本寫死只認 `video/mp4`。
  不修的話 Windows 內建播放器一樣拖不動音檔的時間軸。
- **上傳與轉錄回呼的 mimeType 去掉 `codecs=` 參數**。那是「怎麼編碼」的資訊，
  當成存下來的檔案屬性只會讓對方的白名單比對失敗（Google Drive 的檔案 mimeType、
  AI Desktop ingest 的 `mime_type` 皆受影響）。

### 內部

- 新增 `core/session/captureMode.ts`：三個開關的組合判定收斂成單一事實來源，
  popup（按鈕能不能按）、background（要不要取 streamId）、offscreen（要不要取
  分頁串流）共用同一組規則，不再各自寫條件。
- `selfcheck` 補兩組檢查（13 → 15）：來源組合的完整真值表（8 種組合 × 5 個判定），
  以及新增文案的 8 語系缺譯與佔位符一致性——`savedToast` 少了 `{0}` 不會報錯，
  只會讓 toast 靜默不顯示檔名。

## 1.6.0 — 2026-08-28

1.5.1 之後累積的三批改動，一次發佈：popup UI/UX 依設計稿改版、新增「分頁靜音
自動結束錄影」，以及兩輪架構稽核的修正。

> **設定完全相容**：schema 仍為 v4、欄位與預設值皆未變動，不會觸發任何遷移。
> 已設定的 Client ID／Client Secret、AI Desktop 網址與歸檔資料夾、Google Drive
> 歸檔資料夾、儲存位置、語言與主題全部原封不動保留。

### 架構稽核

出貨前的架構稽核。修掉設定被覆蓋的風險、靜音偵測的誤停風險、一個既有的寫檔
重試缺陷，並補上「錄影自己停了卻沒說明」的最後一條路徑。功能行為不變。

#### Fixed
- **設定讀取失敗時不再把預設值寫回去蓋掉既有設定**：`loadSettings()` 永不 throw，
  讀失敗回傳的是預設值而非使用者資料；popup 拿到後只要動任何一個開關，
  整包預設值就會被寫回，已連好的 Client ID／Secret、AI Desktop 歸檔資料夾
  全數消失。現在讀取沒成功過就一律禁止寫入（`settingsReadOk()`），並在 popup
  顯示「本次變更不會被保存」的橫幅——寧可設定不生效，也不能刪掉既有設定。
- **離開會議頁自動停止後不再毫無說明**：這條既有路徑過去用無原因碼的一般停止，
  錄影自己停了、使用者不知道為什麼。現在回報 `MEETING_ENDED`，比照其他自動停止
  顯示黃色橫幅與「知道了」。
- **靜音偵測不再把「量不到」當成「沒聲音」**。以下三種情況都會讓 analyser 讀到
  零，過去會被誤判為靜音而砍掉錄影，現在一律視為「無從判斷」並歸零重算：
  `AudioContext` 不在 `running`、`getByteTimeDomainData` 拋錯、來源音軌已不是
  `live`。這是本功能最糟的失效模式，三道都擋在 `getDetectionSample()` 裡。
- **音量條讀取失敗與真實靜音分開**：`#levelOf()` 改回傳 `number | null`，
  音量條仍以 0 顯示（視覺無變化），偵測則據此判斷是否可用。
- **OPFS 寫入重試不再可能寫重複位元組**：`OpfsSink` 的單次重試過去直接重寫整個
  chunk，若第一次已寫進一部分才拋錯，那段位元組會出現兩次、產出播不動的檔案。
  現在重試前先 `seek()` 回最後一個確定寫好的位移。
- 移除 `RecordingSession` 中宣告與釋放都在、卻從未被指派的
  `#onDeviceChange` 死碼。

#### Changed
- **工具列圖示換成設計稿的品牌 R 標**（`img/bsos_mark.svg`）：紅色漸層字面 +
  深色外框 + 白色底面，重新產生 16/32/48/128。沿用既有規則——同一張圖要同時
  貼在淺色與深色工具列上，深色工具列靠白色底面看得見、淺色工具列靠外框看得
  見。16/32px 額外描邊補粗骨架，否則細線在小尺寸會整條消失。
- selfcheck 擴充為 13 項並改名 `scripts/selfcheck.mjs`（原
  `silence-watcher.selfcheck.mjs`）。除了純邏輯，現在也驗出貨設定值的合理性，
  以及每個自動停止錯誤碼在 8 語系的文案完整性與佔位符一致性。

### 分頁靜音自動結束錄影

新增「分頁靜音自動結束錄影」。忘了按停止不再產生一路錄到磁碟滿的檔案。
錄製、上傳、佇列等既有流程與設定 schema 皆未變動。

#### Added
- **靜音自動結束**：分頁連續 5 分鐘沒有聲音，自動結束錄影並存檔。開錄後前
  5 分鐘為寬限期（「先按錄影、再進會議室」不會被切掉），因此最快也要滿 10 分鐘
  才可能觸發。走的是既有的自動停止路徑，Drive 直傳、AI Desktop 轉錄回流、
  `.meta.json`、「最近錄製」全部照常。
- **訊號源退化鏈**：規則只有一條——「音訊來源存在且音量大於 0」。分頁優先，
  分頁不可用才退麥克風，兩者都沒有就整個停用。因此「分頁沒有音軌」「關掉分頁
  音訊」「音量滑桿拉到 0」「麥克風錄到一半被拔」全部自動涵蓋，不會誤停。
  來源每 0.5 秒現場重算，不綁死在開錄當下。
- **錄製中說明 Hover**：計時器旁新增資訊點，說明靜音自動結束的條件。
- **未讀提示 badge**：idle 時若有尚未按「知道了」的訊息（靜音／分頁關閉自動停止
  等），工具列圖示亮黃色 `!`。popup 關著時這是唯一的視覺訊號。

#### Changed
- **自動停止的橫幅由紅改黃**：`TAB_CLOSED`（分頁關閉）與 `SILENCE_TIMEOUT`
  歸類為 `AUTO_STOP_CODES`，檔案都已完整存檔，語氣是提示不是錯誤。
  文案與「知道了」按鈕不變。
- **錯誤訊息可帶參數**：`errorMessage(code, ...args)` 比照 `t()` 替換 `{0}`。
  靜音逾時的分鐘數因此由常數帶入文案，不再寫死在各語系翻譯裡。

#### Notes
- 本版固定 5 分鐘、預設開啟、**不提供設定項**，設定 schema 未動（仍為 v4）。
  政策常數集中在 `src/shared/silence.ts`，日後要開放只需把它改成從 settings 讀。
- 偵測邏輯抽成 `SilenceWatcher`（零 import 的純邏輯），附零依賴自我檢查：
  `npm run selfcheck`。
- 設計決策與被否決的方案記錄於 `docs/design/silence-auto-stop.md`。

### popup UI/UX 改版

依設計稿「Capyture Popup」重做 popup 的 UI/UX，並補上一輪架構稽核發現的
穩定性問題。錄影、上傳、佇列等底層流程不變。

#### Added
- **主畫面「儲存位置」資訊列**：`儲存位置：本機 / 下載 / BSOS Record`，
  直接顯示這支錄影會落在哪裡；雲端目的地時尾巴接的是歸檔資料夾名稱。
- **一鍵重新連線圖示**：儲存位置為雲端且沒設 Client Secret（token 約一小時
  就過期）或連線已過期時，資訊列右側出現重新連線按鈕，不必再進設定頁。
- **最近錄製**：主畫面底部可展開最近 8 筆錄影；雲端錄影開 Drive 連結、
  本機錄影開下載資料夾。清單由 background 在存檔完成時寫入
  `chrome.storage.local`（`src/shared/recent.ts`）。
- **說明 Hover**：儲存位置、麥克風裝置、主題、語言、影片畫質、格式都補上
  資訊點。資訊點是 `<button>`，滑鼠 hover 與鍵盤 focus 都看得到，
  螢幕閱讀器讀得到 `aria-label`。
- **渲染錯誤保底**（`<svelte:boundary>`）：popup 單一元件出錯不再整片空白，
  會顯示訊息與重試按鈕；錄影跑在 offscreen，完全不受影響。

#### Changed
- **設定頁第一層**：儲存位置、麥克風裝置、主題、語言四項移到最上層，
  統一為下拉式選單；儲存位置下方即時顯示對應的儲存路徑，未連線則顯示
  紅字引導到「連線設定」。
- **連線設定**：Google Drive／AI Desktop 兩個分頁下方各自顯示連線狀態膠囊；
  連線完成後才出現「歸檔資料夾」，而該設定就是儲存位置資訊的來源。
  Google Drive 未連線時切到 AI Desktop 分頁會直接擋下並說明原因。
- **存檔完成改用 toast**（「頁面儲存完成」，2.4 秒後消失），移除常駐的灰底
  結果卡，減少畫面殘留訊息。
- **音量滑桿移到各音訊開關正下方**，錄製中仍可即時調整；錄製中鎖定的只有
  兩個音訊開關與儲存位置下拉。
- **主畫面版面依設計稿重排**：品牌字標（深色模式自動換圖）、錄製按鈕移到
  分頁標題正下方、音訊卡片標題與資訊點樣式對齊設計稿。

#### Fixed
- **首次連線 Google Drive 會鎖死**：`drive/status` 以 `archive.driveAuthEnabled`
  當連線狀態的前置條件，但那個旗標又要等「儲存位置選成 Drive」才會打開，
  而儲存位置又要等連線成功才能選——三者互相等待，永遠連不上。
  改為只看「有沒有可用的 client ID」；連結帳號時同步把旗標打開。
- **Drive 上傳可能永久卡住**：`fetch` 沒有預設逾時，網路半斷（TCP 卡住不
  RST）時 promise 永遠 pending，`saving` 狀態與補上傳佇列一起停擺。
  所有 Drive 請求改走 `AbortController`（中繼 API 30 秒、8MB 分段 120 秒），
  逾時後照原本的退避 + 斷點續傳路徑重試，不會重頭傳。
- **`bus.send` 的逾時計時器未清除**：部分呼叫逾時長達 10 分鐘
  （`orphan/export`），回應到達後 callback 與 closure 仍活到逾時為止。
- **訊息 handler 的 `sendResponse` 可能被呼叫兩次或對已關閉的接收端呼叫**，
  會冒出未捕捉例外並讓該 context 的訊息通道連帶失效；改為單次回應 + 保護。
- **offscreen 音量推送 Port 可能疊加**：popup 快速開關時舊 Port 的
  `onDisconnect` 不保證先到，會留下多個 20Hz timer。改為同時只保留一條，
  且沒有音源時完全不送訊息。
- **中斷 AI Desktop 時目的地判斷用到已被改動的 derived 值**，導致回退目的地
  可能不如預期；改為在改動設定前先取值。
- 連線設定切換分頁時清空共用的「新增資料夾」輸入與錯誤訊息。
- 自繪下拉補回原生 `<select>` 的鍵盤操作（↑／↓／Home／End／Esc、focus 歸位）。

- 工具列 icon 的 tooltip 從 `Tab Recorder` 改為 `BSOS Record`
  （manifest 的 `action.default_title` 取自 popup 的 `<title>`）。

#### Removed
- `aiDesktop.checkHealth`（已被 `probeHealth` 取代的死碼）。
- popup 的檔名輸入欄與會議 ID／專案欄位——設計稿已無此區塊，檔名固定沿用
  分頁標題（存檔命名規則不變）。

## 1.5.1 — 2026-08-18

### Changed
- **工具列 icon 換成等角立體 R 標**（`img/bsos_r.svg`）：所有邊落在 30° 角度格
  上（0°／30°／60°／90°／120°／150°），重新產生 16/32/48/128。沿用既有的
  「深色外框＋白色填色」規則，同一張圖在淺色與深色工具列都看得見。16px 另外
  加粗描邊——原始線寬只有字高的 4.9%，換算後不到 1px 會整條消失。
- **popup header 標誌同步換成同一個 R**：原本 header 另外畫了一個直立實心
  「R」（垂直／水平／45°），跟工具列 icon 是兩套圖形。現在統一成等角立體 R，
  只留線條吃 currentColor，深／淺色主題都跟得上。

## 1.5.0 — 2026-08-04

UI 全面改版（依 Figma 原型「Copyture popup prototype」重構 popup 介面層；
錄影、上傳、佇列等底層邏輯不動）：

### Added
- **新版品牌視覺**：header 改用 `capyture_logo.svg` 字標（深色模式自動換
  `capyture_logo_D.svg`）；錄影中顯示 `REC_1.svg` 標記；工具列 icon 由
  `normal.svg` 重新產生（16/32/48/128）。
- **設定 → 連線設定**：Google Drive／AI Desktop 兩個分頁。AI Desktop 可填
  三個參數（網址＋Client ID＋Client Secret）；Client ID/Secret 與 Google Drive
  分頁共用同一份加密儲存，任一邊填過另一邊即顯示已填好（僅遮罩狀態，
  不回顯明文）。AI Desktop 網址輸入即持久化，之後不必重填。
- **首頁「檔案與歸檔」**：檔名、Google Drive 資料夾連結（「新增資料夾」
  點選後才展開輸入格）、會議歸檔開關與「檔案儲存位置」三選一
  （本機｜Google Drive｜AI Desktop，各自帶已連線/未連線標示）；
  點到未連線的目的地直接跳到「連線設定」對應分頁。

### Changed
- **Drive 權限升級：`drive.file` → 完整 `drive` scope**——「檔案儲存位置＝
  Google Drive」的資料夾下拉清單可列出並上傳到使用者自己 Drive 的資料夾
  （AI Desktop 模式維持只列 Capyture 建立的資料夾）。既有使用者的
  Client ID／Secret／AI Desktop 設定完全保留；只需重新連結 Google 帳號一次
  取得新 scope（清單 403 時自動清除舊 token 與 refresh token，
  一鍵「重新連線」即恢復；上傳功能在重新授權前照常運作）。
- 「Google Drive 資料夾連結」改為下拉選單（不再顯示 0/50 計數與手動貼連結；
  舊的連結清單資料保留於設定中不會遺失），右上角「新增資料夾」點選後
  出現名稱輸入格，直接在 Drive／AI Desktop 建立並選用。
- 上傳目的地優先序：AI Desktop 連動資料夾 → 使用者選定的 Drive 資料夾 →
  傳統 Capyture/<project> 路徑（未選資料夾時行為與舊版一致）。
- 設定頁改為手風琴結構，順序：主題 → 麥克風 → 連線設定 → 錄製設定 →
  會議錄影提醒。
- 「進階設定」改名「錄製設定」；`詢問儲存位置` 文案改為
  「錄製完畢後儲存本機檔案儲存位置」。
- 主題精簡為 跟隨系統／淺色／深色（schema v3 遷移：舊 6 色自動映射，
  淺色系→淺色、深色系→深色）；工具列圖示不再隨主題切換。

### Removed
- 進階歸檔設定區塊（功能移入首頁「檔案與歸檔」）；首次設定精靈；
  麥克風收音模式選單（底層 processing 設定保留）；主題的字體大小與
  主頁音訊呈現方式；`加入會議ID（自動偵測）`與`建立子資料夾`勾選。

## 1.4.0 — 2026-07-21

custom 模式免重登（使用者回饋：Drive 連線每小時／每次重開瀏覽器就要重新登入）：

### Added
- **選填 Client Secret → Refresh Token 長效授權**：設定 → 自訂 OAuth Client ID
  下新增選填 Client Secret 欄位（同 ID 走 secrets AES-GCM 加密、存檔即清空輸入框、
  永不回顯）。有 secret 時 `DriveAuth` 改走 Authorization Code Flow + PKCE
  （`access_type=offline`、互動授權帶 `prompt=consent`），首次重新授權後取得
  refresh token（加密存本機），之後 access token 全程靜默續期——不再依賴
  Google session cookie，也不再要求重新登入。refresh token 失效（invalid_grant）
  時自動清除並退回授權流程；網路暫時性錯誤保留 refresh token 待重試（15s 逾時）。
- `drive/setClientSecret` 訊息；`drive/status` 回傳 `hasCustomSecret`／
  `hasRefreshToken`（UI 顯示「長效授權已啟用」）。
- 8 語系新增 clientSecret* 字串。

### Changed
- **無 secret 行為完全不變**（implicit flow 向後相容），既有使用者不受影響。
- 換 client ID 或 secret 時一併清除 access token 快取與 refresh token
  （`resetDriveWebAuth`）；移除 client ID 時連同 secret 一併清除。
- 靜默取 token 加入併發去重（上傳佇列／狀態檢查同時要 token 只跑一條流程）。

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
