# Google Drive 直傳設定

Drive 相關功能**預設關閉**，且程式碼中不內建任何 client ID。有兩種啟用方式：

## 方式 A：使用者自備 Client ID（推薦，免改程式碼）

1. [Google Cloud Console](https://console.cloud.google.com/) → 建立專案 → 啟用 **Google Drive API**
2. OAuth 同意畫面設定（External、加入 `https://www.googleapis.com/auth/drive` scope、自己加入 Test users）
3. 「憑證」→ 建立 OAuth 用戶端 ID → 類型選「**網頁應用程式**」
   - 已授權的重新導向 URI 填：`https://<你的擴充功能ID>.chromiumapp.org/`
     （擴充功能 ID 在 chrome://extensions 可見）
   - 同時使用「商店版＋本機開發版」時，把兩個 ID 的 URI 都加進去即可共用同一組
     Client ID（網頁應用程式型別支援多個重新導向 URI），例如：
     `https://<商店版ID>.chromiumapp.org/` 與 `https://<開發版ID>.chromiumapp.org/`。
     設定變更生效可能需要 5 分鐘到數小時。
4. 擴充功能 → ⚙ 設定 → 會議歸檔 → **Drive 連線（進階）** → 開啟總開關 → 貼上 Client ID → 儲存
   - ID 以 AES-GCM 加密後僅存本機，介面只顯示前 6 碼，不會外洩
5. 勾「自動上傳 Google Drive」→ 連結 Google 帳號（走 launchWebAuthFlow）

## 方式 B：發佈者內建（商店版，選用）

把 Client ID 填入 `drive.config.ts`（類型選「Chrome 擴充功能」、填 extension ID）。
注意：此值會以明文出現在 manifest（`getAuthToken` 的硬性限制）——client ID 在
OAuth 規範中本屬公開識別碼，但若不希望任何 ID 進入版控與封裝檔，請用方式 A。
以下為方式 B 的詳細步驟，約 10 分鐘。

## 1. 固定 Extension ID（開發期）

未發佈前，unpacked extension 的 ID 會隨資料夾路徑改變。先固定它：

1. `npm run build` 後到 `chrome://extensions` 載入 `.output/chrome-mv3`
2. 記下顯示的 ID（之後別移動專案資料夾），或
3. （推薦）發佈到 Chrome Web Store 後使用正式 ID——上架後 ID 永久固定

## 2. 建立 Google Cloud 專案與 OAuth Client

1. [Google Cloud Console](https://console.cloud.google.com/) → 建立專案（例如 `tab-recorder`）
2. 「API 和服務」→「程式庫」→ 啟用 **Google Drive API**
3. 「OAuth 同意畫面」：
   - User Type 選 **External**（公司內部用可選 Internal，免審查）
   - 填 App 名稱、支援信箱
   - Scopes 加入 `https://www.googleapis.com/auth/drive`
   - 測試階段把自己與同事加入 **Test users**（未驗證前限 100 人）
4. 「憑證」→「建立憑證」→「OAuth 用戶端 ID」：
   - 應用程式類型選 **Chrome 擴充功能**
   - 項目 ID 填步驟 1 的 Extension ID
5. 複製產生的 Client ID（`xxxx.apps.googleusercontent.com`）

## 3. 填入專案

編輯根目錄的 `drive.config.ts`：

```ts
export const DRIVE_CLIENT_ID = '你的ID.apps.googleusercontent.com';
```

`npm run build` → 重新載入擴充功能 → 會議歸檔 → 勾「錄完自動上傳 Google Drive」→ 連結帳號。

## 4. 公開發佈注意事項

- **Scope 策略**：自 1.5.0 起使用完整 `drive` scope（1.7.0 曾誤退回 `drive.file`，1.7.1 還原），讓「歸檔資料夾」能瀏覽並選用使用者自己的資料夾、子資料夾、捷徑與共用雲端硬碟。`drive` 屬 Google 的 restricted scope，對外發佈前需依 Google 當下規則完成驗證（可能包含第三方安全評估），請以 Google 官方文件為準。背景與被否決的替代方案見 `docs/design/drive-folder-browser.md`。
- **1.7.0 期間連結的帳號**：refresh token 只帶 `drive.file`，續期不會自動升級。瀏覽資料夾時會顯示「重新授權 Google」，按一次即可；在那之前上傳照常運作。
- **驗證**：對外發佈需通過 Google OAuth 驗證（品牌驗證＋scope 說明影片）。未驗證時可用，但使用者會看到「未經驗證」警告且上限 100 人。
- **上傳位置**：沒選歸檔資料夾時，檔案上傳到「我的雲端硬碟/<歸檔子資料夾>/<專案>」（自動建立）。在 設定 → 連線設定 → Google Drive → 歸檔資料夾 可以逐層選擇任一資料夾、捷徑（存進它指向的資料夾）、共用雲端硬碟或與我共用的資料夾；沒有寫入權限的資料夾會標示且不能選。

## 行為摘要

- 錄完 → 本機一定先存檔 → Drive 上傳（8MB 分段、斷網自動續傳、最多重試 5 次、token 過期靜默刷新）→ 成功顯示「在 Drive 開啟」連結
- 上傳失敗**不影響本機檔案**，只顯示提示
- `.meta.json` sidecar 也會一併上傳（若啟用）
