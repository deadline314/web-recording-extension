# TODO — Web Recording Extension

> 對應 `ARCHITECTURE.md`。每個 Milestone 結束都應是「可跑、可驗證」的狀態。
> 進度更新：2026-06-10 — M0~M3 已完成並通過 build + 型別檢查，達到可使用狀態。

## M0 — 專案骨架 ✅
- [x] WXT + Svelte 5 + TypeScript 專案初始化
- [x] 目錄結構建立（`core/` `messaging/` `shared/` `entrypoints/`，依設計稿 §4）
- [x] manifest 權限設定（最小權限；Drive scope 留待 M5 以 optional permission 加入）
- [x] `messaging/protocol.ts` + `bus.ts`：typed message bus（timeout、錯誤序列化、廣播容錯）
- [x] `shared/settings.ts`（schema + 預設值 + 壞資料回退）與 `shared/logger.ts`、`shared/errors.ts`
- [x] 驗證：`wxt build` 成功（90KB）、svelte-check 0 errors

## M1 — 核心錄製（最小可用） ✅
- [x] `SessionStateMachine`（idle→countdown→recording→paused→stopping→saving→error，含 guard）
- [x] `CaptureAdapter` interface + `ChromeTabCapture` 實作（getMediaStreamId → offscreen getUserMedia）
- [x] Offscreen document 生命週期管理（background 建立/回收）
- [x] `codec.ts`：isTypeSupported 偵測，h264→vp9→vp8→webm fallback（開錄前決定）
- [x] `RecordingEngine`：MediaRecorder 包裝，`start(2000)` timeslice、pause/resume/stop
- [x] `OpfsSink`：open/write/finalize，chunk 即寫即釋放
- [x] `OpfsSink` 強化：寫入佇列 + 背壓上限（32）、單 chunk 重試、durability checkpoint（每 32MB close+reopen）
- [x] `LocalDownloadExporter`：OPFS → chrome.downloads，失敗保留原檔可重試
- [x] Popup：當前分頁顯示、開始/停止按鈕、狀態顯示
- [x] 容錯：分頁關閉（track onended）自動停止存檔；連點防護（狀態機 guard + session 鎖）
- [x] 容錯：salvage 路徑（fatal 先保資料再報錯）、stop watchdog（8s）、recorder.onerror
- [x] 容錯：background↔offscreen 心跳（5s，3 次無回應判死亡）
- [x] 容錯：孤兒檔掃描 + 救援/刪除（popup 橫幅）
- [x] 容錯：SW 回收恢復（chrome.storage.session 快照 + 喚醒 ping）
- [ ] 驗證：實機錄 10 分鐘 1080p，記憶體曲線平坦（DevTools Performance Monitor）★ 需要實機測試

## M2 — 音訊管線 ✅
- [x] `AudioPipeline`：Source → Gain → Analyser → MediaStreamDestination + 回放分流
- [x] 音訊來源選擇：分頁音訊 / 麥克風 / 兩者混音
- [x] 麥克風裝置選單（enumerateDevices）+ 降噪/回音消除開關 + 授權流程
- [x] 各來源獨立音量滑桿（GainNode，setTargetAtTime 平滑避免爆音）
- [x] 音量動畫：Analyser → Port 推送（20Hz）→ popup 音量條（CSS transform，GPU 合成）
- [x] 容錯：麥克風權限拒絕降級為僅分頁音訊（degraded 提示）
- [x] 容錯：麥克風中途拔除（track onended）→ 移除混音繼續錄
- [x] 完整 `dispose()`：AudioContext/track/Port 集中清理、冪等
- [ ] 驗證：實機確認音量調整生效、popup 關閉後 Port 自動斷線 ★ 需要實機測試

## M3 — 控制項與體驗 ✅
- [x] 暫停 / 繼續（時長扣除暫停區間）
- [x] 3-2-1 倒數（可取消、可關閉、可選 5 秒；倒數期間預熱 offscreen）
- [x] 錄製計時 + 檔案大小即時顯示（1Hz stats）
- [x] 解析度 / FPS 選單（預設 1080p30）、位元率選單（4/8/12/16 Mbps）
- [x] 鍵盤快捷鍵（chrome.commands：停止、暫停/繼續）
- [x] 設定持久化（chrome.storage.sync，debounce 寫入）
- [x] Badge 狀態顯示（REC / II / ... / !）
- [ ] 錄完命名對話框 + 即時預覽播放（目前以「分頁標題+時間戳」自動命名）

## M3.5 — 會議工作流（v0.2，依主管討論新增） ✅
- [x] UI 簡化：進階設定／會議提醒／會議歸檔全部收合，首屏只剩錄製卡＋音訊卡
- [x] 輸出格式選擇（MP4 H.264/HEVC、WebM VP8/VP9/AV1，不支援自動灰掉＋fallback）
- [x] 會議頁面錄影提醒（通知，可關、網址清單可自訂）
- [x] 會議歸檔（可選，預設關）：自動歸檔到 Downloads/<子資料夾>/<專案>/
- [x] 會議中繼資料：會議 ID（Meet/Zoom/Teams URL 自動抽取）＋專案＋標籤
- [x] sidecar `.meta.json`（單場會議為單位，供 AI Desktop / Brain Graph 分析）
- [x] Drive 資料夾連結清單（最多 50 組、✕ 移除、選用其一、存檔後自動開啟拖放上傳）
- [x] 設定改存 chrome.storage.local（連結清單超過 sync 配額），含舊資料自動遷移

## M4 — 預覽視窗（下一步）
- [ ] Document Picture-in-Picture 預覽（可開關，設定記憶）
- [ ] Fallback：popup 內嵌 `<video>` 預覽
- [ ] 驗證:開/關預覽不影響錄製與記憶體

## M5 — Google Drive OAuth 直傳 ✅（發佈級設計）
- [x] `chrome.identity` OAuth（drive.file 最小 scope，發佈審查負擔最輕）
- [x] `DriveClient`：resumable session、8MB 分段、斷點續傳（查詢已收 offset）、指數退避（max 5）
- [x] 自動建立「我的雲端硬碟/<子資料夾>/<專案>」資料夾結構（find-or-create）
- [x] sidecar .meta.json 一併上傳（multipart）
- [x] 上傳進度 UI（進度條 + 百分比）、成功顯示「在 Drive 開啟」連結
- [x] 容錯：token 過期靜默刷新（401 → invalidate → retry）、失敗保留本機檔且不進 error 狀態
- [x] 泛用化：單一發佈者 client ID 服務所有使用者；未設定時功能優雅停用（drive.config.ts + SETUP-DRIVE.md）
- [ ] 邊錄邊傳模式（chunk 直推 session）——目前錄完再傳，足夠用，待需求再做
- [ ] 驗證：填入 client ID 後實測上傳中斷網 → 恢復續傳 ★ 需要實機測試
- [ ] 發佈前：Google OAuth 驗證（品牌驗證；未驗證限 100 測試使用者）

## M6 — 穩定性與收尾
- [x] OPFS 空殼檔清理（掃描時順手清）+ 配額檢查（開錄前 + 錄製中 30s 巡檢自動停止）
- [x] 錯誤碼統一（ErrCode）+ 使用者可讀錯誤訊息（ERROR_MESSAGES）
- [x] README（安裝、開發、架構導讀）
- [ ] core/ 單元測試（state machine、codec fallback、sink）
- [ ] 長時間錄製壓測（≥1hr）：記憶體、CPU、檔案完整性 ★ 需要實機測試

## M6.5 — 日曆串接評估（依主管討論，建議走 AI Desktop 側）
- [ ] 實際起迄時間：sidecar 已含 startedAt/endedAt → AI Desktop 持 Calendar API 回寫事件長度
- [ ] 與會者名單：AI Desktop 用 meetingId + 時間對應日曆事件抓 attendees
- [ ] 會議簡報附件：同上，讀取日曆事件 attachments 併入單場會議分析
- [ ] （備選）extension 自含 calendar.readonly：僅在 AI Desktop 路線不可行時採用

## M7 — 跨瀏覽器（後期）
- [ ] FirefoxCaptureAdapter（getDisplayMedia 路徑）
- [ ] OAuth 改 launchWebAuthFlow fallback
- [ ] PiP 不支援時的 capabilities 降級
- [ ] `wxt build -b firefox` 驗證
