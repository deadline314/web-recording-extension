<div align="center">
  <img src="../src/public/icon/capy-128.png" width="96" alt="Capyture" />

  <h1>Capyture</h1>

  <p>像水豚一樣淡定的 Chrome 分頁錄影擴充功能</p>
  <p>MP4 輸出 · 會議歸檔 · Google Drive 上傳 · 低記憶體佔用 · 八國語言</p>

  <p><a href="../README.md">English</a></p>
</div>

---

## 簡介

Capyture 是一款以「穩定、輕量、檔案實用」為核心的分頁錄影工具。錄影資料以串流方式寫入磁碟，記憶體用量與錄製時長無關；任何異常（分頁關閉、瀏覽器崩潰、磁碟寫入失敗）都有對應的自動救援路徑，已錄內容不會丟失。

架構說明見 [ARCHITECTURE.md](../ARCHITECTURE.md)，開發進度見 [TODO.md](../TODO.md)，Google Drive 設定見 [SETUP-DRIVE.md](../SETUP-DRIVE.md)。

## 功能特色

<img src="../src/public/icon/capy-head.png" width="20" alt="" /> **錄影核心**

- 一鍵錄製當前分頁，預設輸出 MP4（H.264 + AAC），剪輯軟體與通訊軟體直接可用
- 可選 HEVC、VP9、VP8、AV1 編碼；不支援的選項自動灰階並在執行期自動降級
- 暫停與繼續、3 秒倒數（可關閉）、鍵盤快捷鍵（Alt+Shift+S 停止、Alt+Shift+P 暫停）
- 工具列圖示即時顯示錄製時長（REC、5m、1h05），不開面板也能確認狀態
- 解析度（720p / 1080p / 1440p）、FPS（30 / 60）、影音位元率皆可調，附檔案大小預估

<img src="../src/public/icon/capy-head.png" width="20" alt="" /> **音訊**

- 分頁音訊與麥克風可獨立開關、各自音量增益（0-200%）
- 打開面板即顯示即時音量條：分頁音訊與麥克風皆有待機預覽
- 麥克風三種處理模式：會議（降噪 + 回音消除 + 自動增益）、自然（輕度降噪）、原音（無處理、48 kHz 立體聲），切換立即反映在音量條
- 雙音訊來源皆關閉時有無聲錄製防呆確認；分頁無聲音來源時即時提示

<img src="../src/public/icon/capy-head.png" width="20" alt="" /> **穩定性**

- OPFS 串流寫檔 + 定期 durability checkpoint，記憶體曲線平坦、崩潰最多丟失最後一段
- 分頁被關閉自動停止並存檔；錄製程序心跳監測；停止逾時強制收檔
- 任何致命錯誤先保資料再報錯；異常結束的錄影在下次開啟時可一鍵救援
- 狀態機管理完整生命週期，連點與並發操作被一律擋下

<img src="../src/public/icon/capy-head.png" width="20" alt="" /> **會議工作流（可選，預設關閉）**

- 進入 Google Meet、Zoom、Teams 等會議頁面時跳出錄影提醒（網址清單可自訂）
- 會議歸檔：自動存入「下載/Capyture/專案名/」，會議 ID 自動從網址偵測
- 可選輸出 .meta.json 中繼資料，供 AI 工作流以單場會議為單位分析
- Google Drive 資料夾連結清單（最多 50 組），存檔後可自動開啟拖放上傳
- Google Drive OAuth 直傳：8MB 分段、斷點續傳、指數退避、token 自動刷新

<img src="../src/public/icon/capy-head.png" width="20" alt="" /> **介面**

- 主畫面僅保留錄製與音訊兩張卡片，其餘設定全部收納於設定頁
- 六種主題：經典黑紅、水豚、純白、海洋、森林、櫻花；水豚主題附完整視覺彩蛋
- 字體大小三段可調；介面語言支援繁中、簡中、英、日、西、俄、葡（巴西）、韓，預設跟隨瀏覽器

## 安裝

### 從原始碼建置

```bash
npm install
npm run build
```

開啟 `chrome://extensions`，啟用「開發人員模式」，點「載入未封裝項目」並選擇 `.output/chrome-mv3` 資料夾。

### 開發模式

```bash
npm run dev      # HMR 開發模式
npm run compile  # svelte-check 型別檢查
npm run zip      # 產出可上架的 zip
```

## 使用方式

1. 切換到要錄製的分頁，點工具列的 Capyture 圖示
2. 視需求調整音訊來源與音量（音量條會即時顯示輸入）
3. 點「開始錄製此分頁」；面板可關閉，錄製不中斷
4. 完成後點「停止並存檔」或按 Alt+Shift+S，影片自動下載

受限頁面（chrome:// 與 Chrome 線上應用程式商店）無法錄製，這是瀏覽器的安全限制。

## Google Drive 整合

Drive 相關功能預設關閉，且程式碼與安裝包中不含任何 OAuth 憑證。啟用方式：

1. 依 [SETUP-DRIVE.md](../SETUP-DRIVE.md) 建立自己的 OAuth Client ID（約十分鐘）
2. 設定、會議歸檔、「Drive 連線（進階）」中開啟總開關並貼入 Client ID
3. Client ID 以 AES-GCM 加密後僅存於本機，介面永不顯示完整值

免 OAuth 的替代方案：安裝 Google Drive 桌面版並同步「下載/Capyture」資料夾，每次歸檔即自動上傳。

## 隱私與權限

所有錄影資料僅存於本機；除使用者主動啟用的 Google Drive 上傳外，本擴充功能不傳送任何資料到任何伺服器，也不含任何追蹤或分析。詳見 [PRIVACY.md](../PRIVACY.md)。

| 權限 | 用途 |
|------|------|
| tabCapture | 擷取分頁影音 |
| offscreen | 在背景執行錄製管線 |
| downloads | 將完成的影片存到下載資料夾 |
| storage | 儲存設定與錄製暫存 |
| tabs | 讀取分頁標題作為預設檔名 |
| notifications | 會議頁面錄影提醒 |
| identity | Google Drive OAuth（功能預設關閉） |

## 技術架構

WXT + Svelte 5 + TypeScript，Manifest V3。擷取走 tabCapture + offscreen document + MediaRecorder 硬體編碼；音訊以 Web Audio 管線處理；暫存以 OPFS 串流寫入。擷取層（CaptureAdapter）、儲存層（StorageSink）、匯出層（Exporter）皆為可抽換介面，新增瀏覽器或儲存目的地不需改動核心。完整設計文件見 [ARCHITECTURE.md](../ARCHITECTURE.md)。

```
src/
├── entrypoints/   # background / offscreen / popup / mic-permission（薄殼）
├── core/          # 純邏輯：capture / audio / recording / storage / session / auth
├── messaging/     # 型別安全的跨 context 訊息匯流排
└── shared/        # settings / i18n / secrets / logger / errors
```

## 授權

見 [LICENSE](../LICENSE)。
