/**
 * Google Drive OAuth 設定。
 *
 * 安全設計：預設「不」在程式碼中內建任何 client ID——
 * 使用者在 設定 → 會議歸檔 → Drive 連線（進階） 自行貼入，
 * ID 以 AES-GCM 加密後僅存於本機（chrome.storage.local），UI 不回顯完整值。
 *
 * 發佈者若要為商店版內建 client ID（走 chrome.identity.getAuthToken），
 * 可在建置前填入下方常數；注意 manifest 中的 oauth2.client_id 必然是明文，
 * 這是 Chrome 的限制，也是 OAuth 規範中 client ID 本就屬公開識別碼的原因。
 */
export const DRIVE_CLIENT_ID = 'REPLACE_ME.apps.googleusercontent.com';

/**
 * 完整 drive scope（自 1.5.0 起）：「儲存位置＝Google Drive」要能瀏覽並選用使用者自己的
 * 資料夾、子資料夾、捷徑與共用雲端硬碟；drive.file 只看得到本擴充功能建立過的資料夾。
 *
 * ⚠️ 1.7.0 曾誤把這裡退回 drive.file 出貨，1.7.1 還原（repo owner 2026-09-15 確認）。
 * 那段期間連結的帳號由 DriveAuth.grantedScope() 偵測並引導重新授權一次，
 * 見 docs/design/drive-folder-browser.md。
 * 完整 drive 屬 Google 的受限 scope，對外發佈前需依 Google 當下規則完成 OAuth 驗證。
 */
export const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive'];
