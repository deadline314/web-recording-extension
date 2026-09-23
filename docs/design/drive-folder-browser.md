# Drive 歸檔資料夾瀏覽器（子資料夾／捷徑／共用雲端硬碟）＋ 說明氣泡修正

> 狀態：已定案，實作於 1.7.1
> 決策來源：2026-09-15 repo owner 需求「Capyture 也新增和 BSOS Clip 一樣的 Google Drive 選取功能，
> 並確保所有 Hover 都不會超出畫面或滑鼠放上去就馬上消失」。資料夾瀏覽的互動設計沿用
> BSOS Clip 已定案的版本（該 repo 的 `design/drive-archive-folder/DESIGN.md`），本文件只記錄
> Capyture 的差異與新發現。

## 1. 需求

1. 設定 → 連線設定 → Google Drive →「歸檔資料夾」可以選到下一層（任意深度）的資料夾。
2. 可以選捷徑（存的是捷徑指向的資料夾）、共用雲端硬碟、與我共用的資料夾。
3. 所有說明氣泡（ⓘ）都不能超出 popup，也不能滑鼠一放上去就消失。
4. 不動使用者既有設定：Client ID／Secret、已選的歸檔資料夾、AI Desktop 設定都照舊。

## 2. 名詞

| 名詞 | 定義 |
| --- | --- |
| 層 | 瀏覽器目前顯示的一個清單：首頁（三個入口）、清單層（共用雲端硬碟清單／與我共用）、資料夾 |
| 清單層 | 不是資料夾、沒有 id 可存的層，不能選也不能建 |
| 顯示路徑 | 存進 `archive.driveFolderName` 的字串，如「專案 / 2026 / 週會」，主畫面直接顯示 |
| 完整 drive scope | `https://www.googleapis.com/auth/drive`；`drive.file` 只看得到本擴充功能建立的檔案 |

## 3. 說明氣泡的兩個 bug（1.7.0 實測）

### 3.1 超出畫面

舊做法是純 CSS：`.tip-body` 以 `position:absolute` 掛在 ⓘ 旁邊，靠左或靠右由呼叫端寫死
（`help(text, 'left' | 'right')`）。用 1.7.0 發佈檔配 chrome stub 在 400px 寬的 iframe 裡
逐一量測，30 個氣泡有 8 個往左超出 popup：

| 位置 | 超出 |
| --- | --- |
| 連線設定 → Client ID | 左 170px |
| 連線設定 → Client Secret | 左 83px |
| 連線設定 → 歸檔資料夾（Drive／AI） | 左 156px |
| 連線設定 → AI Desktop 網址 | 左 126px |
| 會議錄影提醒 | 左 9px |
| 錄製設定 → 畫質／格式 | 左 169px／195px |

原因：「靠右」＝氣泡右緣對齊 ⓘ，ⓘ 卻在窄標籤右邊、離 popup 左緣不到 100px，250px 寬的氣泡
必然往左穿出。呼叫端無從得知實際空間，位置不該由它決定。

### 3.2 滑鼠放上去就馬上消失

1. ⓘ 只有 12×12px，CSS `:hover` 一離開就收。停在圖示邊緣時一兩個像素的抖動就離開熱區。
2. absolute 的氣泡會把文件的可捲動高度撐大，而 Chrome popup 的高度跟著內容走：
   氣泡一出現 popup 就變高或冒出捲軸、版面位移，滑鼠下的 ⓘ 被移走，氣泡隨即消失。

### 3.3 修法（`components/InfoTip.svelte`＋`components/tipPlacement.ts`）

- `position:fixed`，依錨點與氣泡的實際尺寸決定位置：預設下方左對齊，右邊放不下往左收，
  下方放不下翻到上方，永遠留 8px 邊距。fixed 不影響文件高度，popup 不會跟著跳。
- 熱區放大到 24×24（6px 透明內距配 -6px 外距，版面位置不變）。
- 離開後 150ms 才收，這段時間回到錨點就取消。
- 捲動／視窗變動時跟著錨點重新定位，錨點離開視窗才收起。
- 視窗寬度用 `documentElement.clientWidth`：popup 內容超過 600px 出現捲軸時扣掉捲軸。
- 保留舊行為：可用鍵盤 focus 叫出、在 `<label>` 內點 ⓘ 不會切換勾選框、點 ⓘ 不會關掉開著的下拉。

定位規則是純函式，`npm run selfcheck` 把 400×600 的 popup 以 12px／24px 為間隔掃過
四種氣泡尺寸（3,000+ 組），任一組超出邊界即失敗。

## 4. 授權 scope：1.7.0 的回歸與偵測

### 4.1 發現

子資料夾、捷徑、共用雲端硬碟都要完整 drive scope。檢查發佈檔：

```
capyture-1.5.1-chrome.zip  googleapis.com/auth/drive
capyture-1.6.0-chrome.zip  googleapis.com/auth/drive
capyture-1.7.0-chrome.zip  googleapis.com/auth/drive.file   ← 回歸
```

1.5.0 的 CHANGELOG 明載已升級為完整 drive；`drive.config.ts` 在 1.6.0 的 commit 被刪除、
1.7.0 的 commit 以 1.0.0 的內容（drive.file）加回，於是 1.7.0 默默退回 drive.file 出貨。
症狀是 1.7.0 的資料夾下拉只列得出本擴充功能建立過的資料夾。

**定案（repo owner 2026-09-15）：還原完整 drive scope。** `selfcheck` 新增斷言
`DRIVE_SCOPES` 必須含完整 drive，防止再次無聲回歸。

### 4.2 1.7.0 期間連結的帳號

續期（refresh token、靜默 implicit flow）沿用的是**當初同意過的** scope，程式要求的 scope
變大時不會自動升級。這些帳號的 token 呼叫 Drive API 不會報錯，只會安靜地少回資料——
使用者會以為自己的資料夾不見了。所以：

- `DriveAuth` 把 token 回應裡的 `scope` 一起記進 session 快取；舊快取沒有記的，
  問 `oauth2.googleapis.com/tokeninfo` 一次（POST 表單，token 不進網址）並補記。
  查不到一律放行，不因查詢失敗擋功能。
- 瀏覽、解析捷徑、建立資料夾前檢查 scope，不足就拋 `DRIVE_SCOPE_UPGRADE`，
  瀏覽器顯示原因＋「重新授權 Google」。
- **上傳路徑不檢查**：舊 scope 上傳到自己建立的資料夾照常可用，不能因此擋錄影歸檔。
- `DriveAuth.reauthorize()` 直接跑互動授權（有 secret → code flow＋`prompt=consent`；
  無 secret → implicit），**繞過快取與舊 refresh token**（`getToken(true)` 會先回快取或
  用舊 refresh token 續期，拿到的仍是舊 scope）。使用者取消時什麼都不動，既有長效授權照常可用。

### 4.3 被否決的做法

| 做法 | 否決理由 |
| --- | --- |
| 維持 drive.file | 功能做不出來：看不到使用者既有的資料夾、捷徑、共用雲端硬碟 |
| Google Picker（drive.file 下由使用者挑檔授權） | 需要載入 apis.google.com 的遠端腳本，MV3 禁止擴充功能頁面執行遠端程式碼 |
| 升級時清掉所有 refresh token 強制重連 | 會讓 1.5.x／1.6.0 已有完整 scope 的使用者也被迫重連；而且取消授權就連上傳都斷 |
| 舊快取沒記 scope 就丟掉快取重取 | implicit flow（沒填 secret）的靜默重取依賴 Google cookie，可能提早斷線 |

## 5. 瀏覽器行為（與 BSOS Clip 相同的部分摘要）

- 內嵌展開、不做浮層；最上層三個入口：我的雲端硬碟／共用雲端硬碟／與我共用。
- 點資料夾＝進入；在所在層按「選擇「名稱」」＝選定。清單層的按鈕寫「請先進入一個資料夾」。
- 捷徑在進入時才解析；目標不存在時錯誤掛在該列底下，不靜默消失。
- 無寫入權限（`canAddChildren === false`）的資料夾可以進入、不能選也不能建，停用原因在 hover。
- 在目前這一層「建立」資料夾並直接選用（同名既有則沿用）。
- 已選資料夾時，首頁多一列「改用預設資料夾」，回到 `BSOS Record/<專案>` 路徑模式。
- 每層一頁 100 筆、「載入更多」；本次 popup 內快取每一層，關閉即釋放。
- 世代計數丟棄過期回應：快速連點時，慢回來的上一層清單不會蓋掉目前這層。

## 6. Capyture 特有的差異

| 項目 | Capyture |
| --- | --- |
| 位置 | 設定 → 連線設定 → Google Drive → 歸檔資料夾（取代原本的下拉＋建立列） |
| 設定欄位 | `archive.driveFolderId`／`archive.driveFolderName`（schema 仍為 v4，不遷移） |
| 預設 | `driveFolderId` 空字串＝`<subfolder>/<專案>` 路徑模式；觸發鈕顯示「BSOS Record（預設）」而不是「— 請選擇 —」 |
| 上傳失敗 | 維持既有行為：排入補上傳佇列，本機檔案保留 |
| AI Desktop 分頁 | 不變：仍只列 AI Desktop 後端連動的資料夾 |
| 測試 | 沒有 vitest；純函式規則進 `scripts/selfcheck.mjs`（Node 原生 type stripping 直接載入） |

### 6.1 相容性

- 舊版存的 `driveFolderName` 是單一名稱（例如「會議錄影」），照原樣顯示，不需轉換。
- 選定時只寫 `driveFolderId` 與 `driveFolderName`；harness 比對整份設定，其他欄位零變動。
- 所有 files API 加上 `supportsAllDrives=true`：對我的雲端硬碟沒有副作用，對共用雲端硬碟是必要條件
  （沒帶時建立資料夾與上傳一律 404）。

## 7. 驗證紀錄（2026-09-15）

以 build 出來的 popup 配 chrome stub，跑在 400px 寬的 iframe（高度依內容調整，模擬 Chrome popup）。

- 說明氣泡：8 個語系 × 6 個畫面狀態（主畫面錄影中、設定頁、Drive 分頁、AI 分頁、會議提醒、
  錄製設定）共 240 個氣泡，全部在 popup 內、不撐高 popup、離開後收起；1.7.0 同條件 8/30 超出。
- 真實滑鼠：停在 ⓘ 外 5px（24px 熱區內）氣泡不消失；寬限期內回到錨點不閃；捲動時氣泡跟著錨點並在
  近底邊時翻到上方；鍵盤 focus 顯示、blur 收起；`<label>` 內點 ⓘ 不切換勾選框。
- 資料夾：逐層進入並選定 → `driveFolderId=f2a1`、`driveFolderName=專案 / 2026 / 週會`，主畫面
  「儲存位置：Google Drive / 專案 / 2026 / 週會」；只寫 1 次、只變動這兩個欄位。
- 捷徑解析後存目標 id、清單請求帶目標的 `driveId`；壞捷徑在該列顯示「資料夾已不存在…」。
- 共用雲端硬碟：唯讀磁碟可進入但不能選／建（hover 有原因）；在「行銷部」建立 → `parentId=sd1`、
  顯示路徑「行銷部 / 新錄影」。與我共用可進入並選定。
- 改回預設 → 兩個欄位清空，主畫面回到「Google Drive / BSOS Record」。
- scope 不足 → 顯示原因與「重新授權 Google」→ 送出 `drive/reauthorize` → 清單載入。
- 一般錯誤 → 顯示「重新嘗試」→ 重試成功；Esc 收起；回到同一層命中快取不重打網路。
- Drive 未連線時不顯示瀏覽器；AI Desktop 分頁的下拉與建立列照舊。

### 7.1 未在真實 Google 帳號驗證

- 實際上傳到共用雲端硬碟（`supportsAllDrives` 依 Drive API 文件加上）。
- `tokeninfo` 回應的 scope 格式與 1.7.0 帳號的重新授權流程（已用 curl 確認端點接受 POST 表單並回 CORS 標頭）。
- 大量「與我共用」項目時的清單速度。
