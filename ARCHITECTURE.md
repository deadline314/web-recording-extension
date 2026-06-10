# Web Recording Extension — 架構設計稿

> 版本：v0.1（2026-06-10）
> 目標瀏覽器：Chrome（Manifest V3）優先，架構保留 Firefox / Edge / Safari 擴充空間

---

## 1. 設計目標與原則

| 目標 | 對應策略 |
|------|----------|
| 成本最小化 | 零後端、零雲端費用；全部跑在瀏覽器內 |
| 效能最大化 | `tabCapture` 直取 render pipeline、`MediaRecorder` 硬體編碼、不用 WebCodecs 逐幀處理 |
| 記憶體平坦 | timeslice 切片 + OPFS 串流寫檔，記憶體用量與錄製時長脫鉤 |
| 低階機器可用 | 無大型 framework runtime（Svelte 編譯期消失）、音量動畫走 `requestAnimationFrame` + Analyser |
| 跨瀏覽器 | 擷取層抽象成 `CaptureAdapter`，核心邏輯與瀏覽器 API 解耦 |
| 可維護 / 可擴充 | 分層架構、介面導向、單向資料流、typed message protocol |
| 高容錯 | 狀態機管理生命週期、每層有錯誤回收路徑、分頁關閉自動停止存檔 |

### 非目標（v1 不做）
- 螢幕/視窗錄製（僅分頁）、攝影機畫中畫、影片剪輯、雲端服務後端

---

## 2. 技術選型

| 項目 | 選擇 | 理由 |
|------|------|------|
| 建置框架 | **WXT** (^0.20) | 跨瀏覽器建置、HMR、bundle 最小、開源免費 |
| UI | **Svelte 5** + TypeScript | runtime 極小、編譯期響應式，音量動畫零負擔 |
| 擷取 | `chrome.tabCapture.getMediaStreamId` + **Offscreen Document** | MV3 中唯一能長時間持有 MediaStream 的環境 |
| 編碼 | `MediaRecorder`（h264 → vp9 → vp8 fallback） | 硬體加速、CPU 占用最低 |
| 音訊 | Web Audio API（Source → Gain → Analyser → 分流） | 一條 pipeline 同時解決音量調整、動畫、混音 |
| 暫存 | **OPFS**（Origin Private File System） | 串流 append 寫檔，記憶體平坦 |
| 本機儲存 | `chrome.downloads` | 原生下載、可自訂檔名 |
| 雲端儲存 | Google Drive **resumable upload** + `chrome.identity` | 邊錄邊傳、斷線續傳、免完整檔案落地 |
| 預覽 | Document Picture-in-Picture（優先）/ popup 內嵌 `<video>` | 原生浮動視窗、可關閉、開銷極小 |

---

## 3. 高層架構與資料流

```
┌─────────────┐  typed messages   ┌──────────────────┐
│  Popup UI    │◄───────────────►│ Background (SW)    │
│  (Svelte)    │                  │ - 會話狀態機       │
│  控制項/音量條│                  │ - getMediaStreamId │
└─────┬────────┘                  │ - offscreen 生命週期│
      │ Port (volume meter        └────────┬───────────┘
      │  stream, 60fps→throttled)          │ streamId
      ▼                                    ▼
┌────────────────────────── Offscreen Document ──────────────────────────┐
│                                                                          │
│  getUserMedia(tab streamId)        getUserMedia(mic)                     │
│        │                                │                                 │
│        ▼                                ▼                                 │
│   VideoTrack ─────────────────┐   ┌─ AudioPipeline (Web Audio) ─────────┐│
│                               │   │ Source → GainNode → AnalyserNode ───┼┼─► 音量資料 → UI
│   TabAudio ──► Source ──► Gain┼──►│ → MediaStreamDestination            ││
│                          └────┼──►│ → AudioContext.destination (回放)   ││
│                               │   └─────────────────────────────────────┘│
│                               ▼                                          │
│                    ┌─ RecordingEngine ─┐    2s timeslice    ┌─────────┐  │
│                    │ MediaRecorder      │──── Blob chunk ──► │ OpfsSink │  │
│                    │ codec 偵測/fallback │   （即寫即釋放）   └────┬────┘  │
│                    └────────────────────┘                        │       │
└──────────────────────────────────────────────────────────────────┼───────┘
                                                                   ▼ 錄製結束
                                              ┌────────────────────────────┐
                                              │ Exporter                    │
                                              │ ├ LocalDownloadExporter     │
                                              │ └ DriveResumableExporter    │
                                              │   （可邊錄邊推 chunk）       │
                                              └────────────────────────────┘
```

關鍵點：**重活全部在 offscreen document**（擷取、音訊、編碼、寫檔）。Background 只做協調與狀態，popup 只做顯示——popup 關掉錄製不中斷。

---

## 4. 模組分層與目錄結構

```
src/
├── entrypoints/                # WXT 入口（薄殼，只做組裝）
│   ├── background.ts           # 狀態機宿主、訊息路由、offscreen 管理
│   ├── offscreen/              # 錄製執行環境
│   │   ├── index.html
│   │   └── main.ts             # 組裝 capture + audio + recorder + sink
│   └── popup/                  # Svelte UI
│       ├── index.html
│       ├── App.svelte
│       └── components/         # VolumeMeter, RecordControls, SettingsPanel...
│
├── core/                       # 純邏輯，不依賴 UI，可單元測試
│   ├── capture/
│   │   ├── CaptureAdapter.ts   # interface：acquire/release tab+mic stream
│   │   └── ChromeTabCapture.ts # Chrome 實作（未來：FirefoxCapture.ts）
│   ├── audio/
│   │   └── AudioPipeline.ts    # Gain/Analyser/混音/裝置切換，含 dispose()
│   ├── recording/
│   │   ├── RecordingEngine.ts  # MediaRecorder 包裝：start/pause/resume/stop
│   │   └── codec.ts            # isTypeSupported 偵測 + fallback 鏈
│   ├── storage/
│   │   ├── StorageSink.ts      # interface：write(chunk)/finalize()/abort()
│   │   ├── OpfsSink.ts         # OPFS 串流寫檔 + 殘檔清理
│   │   └── exporters/
│   │       ├── Exporter.ts     # interface
│   │       ├── LocalDownload.ts
│   │       └── DriveResumable.ts # OAuth、分段上傳、指數退避重試
│   └── session/
│       ├── SessionStateMachine.ts # idle→countdown→recording→paused→stopping→saving→done/error
│       └── types.ts
│
├── messaging/
│   ├── protocol.ts             # 所有跨 context 訊息的 discriminated union 型別
│   └── bus.ts                  # 包裝 runtime.sendMessage/Port，型別安全收發
│
└── shared/
    ├── settings.ts             # chrome.storage.sync 設定（schema + 預設值 + migration）
    └── logger.ts               # 分級 log，production 可關
```

依賴方向（單向）：`entrypoints → core / messaging / shared`。`core` 不 import 任何 entrypoint 或 UI；瀏覽器專屬 API 只出現在 adapter 實作內。

---

## 5. 核心介面（抽象層）

```ts
// capture/CaptureAdapter.ts — 跨瀏覽器擴充點
interface CaptureAdapter {
  capabilities(): CaptureCapabilities;            // 各瀏覽器支援度差異
  acquireTabStream(req: TabCaptureRequest): Promise<MediaStream>;
  acquireMicStream(req: MicRequest): Promise<MediaStream>;
  releaseAll(): void;
}

// storage/StorageSink.ts — 暫存層擴充點
interface StorageSink {
  open(meta: RecordingMeta): Promise<void>;
  write(chunk: Blob): Promise<void>;              // 即寫即釋放
  finalize(): Promise<RecordingArtifact>;         // 回傳 OPFS file handle
  abort(): Promise<void>;                         // 錯誤時清殘檔
}

// storage/exporters/Exporter.ts — 儲存目的地擴充點
interface Exporter {
  export(artifact: RecordingArtifact, onProgress: (p: Progress) => void): Promise<ExportResult>;
}
```

新增瀏覽器 = 補一個 `CaptureAdapter`；新增儲存位置（Dropbox、S3…）= 補一個 `Exporter`。核心流程不動。

---

## 6. 會話狀態機

```
idle ──start──► countdown(3s,可跳過) ──► recording ◄──resume── paused
                                          │  │ pause ────────────┘
                                          │  └ stop / tab closed / error
                                          ▼
                                       stopping ──► saving ──► done
                                          │            │
                                          └── error ◄──┘ （含部分檔案救援）
```

- 狀態唯一儲存在 background；popup/offscreen 透過訊息同步，popup 重開可恢復畫面。
- 所有轉移都有 guard，非法轉移直接拒絕並 log——避免 race（例如連點 stop）。

## 7. 訊息協定（節錄）

```ts
type Msg =
  | { type: 'session/start'; cfg: RecordingConfig }
  | { type: 'session/pause' } | { type: 'session/resume' } | { type: 'session/stop' }
  | { type: 'session/stateChanged'; state: SessionState; stats: RecordingStats }
  | { type: 'audio/setGain'; source: 'tab' | 'mic'; value: number }
  | { type: 'audio/level'; tab: number; mic: number }     // Port 推送，~20Hz
  | { type: 'export/progress'; percent: number }
  | { type: 'error'; code: ErrCode; detail: string };
```

音量動畫走長連線 Port（offscreen → popup），popup 關閉即自動斷線停止推送，不浪費資源。

---

## 8. 記憶體管理策略（重點）

1. `MediaRecorder.start(2000)`：每 2 秒吐一個小 Blob。
2. `ondataavailable` → 立刻 `OpfsSink.write(chunk)` → 不保留任何 chunk 引用 → GC 回收。記憶體中永遠只有「處理中的那一段」（約幾 MB）。
3. 錄完 `finalize()` 拿 OPFS file handle，串流交給 Exporter（`stream()` 而非整檔讀進記憶體）。
4. Drive 模式可選「邊錄邊傳」：chunk 同時推進 resumable session，完整檔案不必佔本機空間。
5. 嚴格 `dispose()` 紀律：AudioContext.close、track.stop、URL.revokeObjectURL、Port disconnect，集中在 session teardown 一次清理。
6. 啟動時掃描 OPFS 清理上次異常殘檔；寫入前以 `navigator.storage.estimate()` 檢查配額。

## 9. 容錯設計（強化版）

### 9.1 故障情境對照表

| 情境 | 偵測方式 | 處理 |
|------|---------|------|
| 錄製中分頁被關 / 擷取被瀏覽器終止 | video track `onended` | 自動 finalize → 存檔，檔案不丟，UI 顯示「已自動停止」原因 |
| codec 不支援 | `isTypeSupported` 預檢 | h264 → vp9 → vp8 → webm fallback 鏈；全失敗在「開始前」就回報，不會錄到一半才爆 |
| MediaRecorder 內部錯誤 | `recorder.onerror` | fatal 路徑：強制 stop → **救援已寫入資料**（close 而非 abort）→ 列入孤兒檔可匯出 |
| OPFS 單次寫入失敗 | write promise reject | 同一 chunk 重試 1 次；仍失敗 → fatal 救援路徑 |
| 寫入速度跟不上（背壓） | 寫入佇列深度 > 上限 | 視為磁碟異常 → fatal 救援，避免 chunk 在記憶體堆積爆掉 |
| OPFS 配額不足 | 開錄前 + 錄製中每 30s `storage.estimate()` | 開錄前不足直接拒絕；錄到一半逼近上限 → 自動停止存檔（保住已錄內容） |
| 瀏覽器/系統崩潰 | （無法即時偵測） | **durability checkpoint**：每 N MB close+reopen OPFS writable，崩潰最多丟最後一段；重啟後孤兒檔可救援 |
| offscreen 無回應/崩潰 | background 心跳 ping（5s 一次，連 3 次無 pong） | 判定死亡 → 標記 error、回收 offscreen，孤兒檔下次可救援 |
| stop 卡死（onstop 不觸發） | stop watchdog（15s timeout） | 強制 finalize，拿得到多少存多少 |
| service worker 被回收 | 喚醒時讀 `chrome.storage.session` 快照 | ping offscreen 確認還活著 → 恢復追蹤；死了 → 清理 + 標記孤兒 |
| popup 關閉 | Port `onDisconnect` | 不影響錄製；音量推送自動停止（不浪費 CPU） |
| 麥克風權限拒絕/失敗 | getUserMedia reject | 降級為僅分頁音訊，回傳 degraded 標記提示使用者，不中斷流程 |
| 麥克風錄到一半被拔 | `devicechange` + mic track `onended` | 從混音中移除 mic、繼續錄分頁音訊，通知 UI |
| 受限頁面（chrome:// 等） | getMediaStreamId reject | 開始前明確報錯「此頁面不允許錄製」 |
| 連點/並發操作 | 狀態機 transition guard + 單一 session 鎖 | 非法轉移直接拒絕並 log，不會產生兩個錄製 |
| 訊息逾時 | bus 每次 send 帶 timeout | 不會永久 pending；逾時走錯誤路徑 |
| 廣播對象不存在（popup 已關） | sendMessage reject | 一律 swallow，廣播失敗不影響核心流程 |
| 下載失敗/被取消 | `downloads.onChanged` interrupted | OPFS 原檔保留，可重試匯出；成功才刪暫存 |
| Drive 上傳中斷（M5） | HTTP 5xx/斷網 | resumable 查 offset 斷點續傳，指數退避 max 5 次；最終失敗保留本機檔 |
| OAuth token 過期（M5） | 401 | `chrome.identity` 靜默刷新，失敗才跳互動授權 |

### 9.2 救援（salvage）原則

任何 fatal 錯誤都走同一條救援路徑：**先保資料，再報錯**。
1. 停掉 MediaRecorder（watchdog 保底）→ 2. flush 寫入佇列 → 3. `close()` OPFS 檔案（絕不 `abort()` 丟資料）→ 4. 通知 UI 錯誤 + 「已救回 X MB，可匯出」。

### 9.3 孤兒檔回收

- 開錄正常結束且匯出成功 → 才刪除 OPFS 暫存。
- popup 每次打開掃描 OPFS：發現孤兒檔 → 顯示救援橫幅（匯出 / 刪除）。
- 確保任何 crash 場景下，使用者已錄的內容都有第二次拿回來的機會。

### 9.4 清理紀律（dispose）

teardown 集中一處、冪等、每一步獨立 try/catch：stop tracks → AudioContext.close → 斷 Port → revokeObjectURL → 刪暫存（僅成功匯出後）→ close offscreen。任何一步失敗不阻擋其他步驟。

## 10. 跨瀏覽器策略

| 能力 | Chrome/Edge | Firefox | Safari |
|------|------------|---------|--------|
| 分頁擷取 | tabCapture + offscreen ✅ | `getDisplayMedia` adapter（無 offscreen，改在 extension page） | 限制多，後期評估 |
| OPFS | ✅ | ✅ | 部分 ✅ |
| Doc PiP 預覽 | ✅ | ❌ → fallback popup 內嵌預覽 | ❌ → 同左 |
| identity OAuth | ✅ | 改 `launchWebAuthFlow` | 改 launchWebAuthFlow |

v1 只實作 Chrome adapter，但所有瀏覽器差異點都已隔離在 adapter / capabilities 後面。

## 11. 功能規格對照

| # | 需求 | 方案 |
|---|------|------|
| 1 | 錄任何分頁 | popup 列出分頁（含目前分頁快捷）→ tabCapture |
| 2 | 跨瀏覽器 | WXT + CaptureAdapter（§10） |
| 3 | 儲存位置 | 設定頁選 本機/Drive；Exporter 抽換 |
| 4 | 預覽視窗可關 | Document PiP，開關記在設定 |
| 5 | 音訊來源/音量/動畫 | 分頁音訊與麥克風可獨立開關、各自 Gain 滑桿、Analyser 驅動雙音量條動畫 |
| 6 | 加值控制項 | 暫停/繼續、3-2-1 倒數、快捷鍵（chrome.commands）、解析度 FPS 選單（預設 1080p30）、位元率上限、錄製計時 + 檔案大小即時顯示、錄完重新命名、麥克風裝置選單 + 降噪開關 |

## 12. 權限（manifest）

`tabCapture`, `offscreen`, `downloads`, `storage`, `identity`（Drive）, `commands`（快捷鍵）, `tabs`（列分頁標題）, `notifications`（會議提醒）。原則：最小權限，Drive 相關 scope 用 optional permission 延後到使用者啟用時才要求。

## 13. 會議工作流與 AI Desktop 整合策略

分工原則：**Extension 負責「錄得到、標得上、放對位置」，AI Desktop 負責「讀得懂、沉澱、檢索」**。Extension 保持輕量，不做轉錄/分析。

### 13.1 交接介面：歸檔資料夾 + sidecar（已實作，可選）

```
Downloads/
└── TabRecorder/                ← 歸檔子資料夾（可自訂）
    └── <專案>/                  ← 依專案自動分層
        ├── 會議名-20260610-153000.webm
        └── 會議名-20260610-153000.meta.json   ← sidecar 中繼資料
```

sidecar schema（`tab-recorder/meeting-meta@1`）：fileName、meetingId（自動從 Meet/Zoom/Teams URL 抽取）、project、tags[]、tabTitle、startedAt/endedAt（實際起迄時間）、durationMs、sizeBytes、autoStopReason、driveFolder。

AI Desktop 以資料夾為入口，依 sidecar 做「單場會議」分析、Brain Graph 標註（會議 ID / 專案 / Tag 皆已在 JSON 內），文字沉澱與「小編小修」在 AI Desktop 側進行（影片是事實源，文字可改）。

### 13.2 Drive 歸檔兩階段

| 階段 | 方式 | 狀態 |
|------|------|------|
| v1（輕量） | 使用者貼 Drive 資料夾連結（最多 50 組、可移除、可選用），存檔後自動開啟該資料夾拖放上傳 | ✅ 已實作 |
| v1.5（免 OAuth 全自動） | Google Drive 桌面版同步歸檔資料夾（下載/TabRecorder）：每次歸檔自動上傳，續傳/重試由 Drive 客戶端處理，extension 零權限 | ✅ 可用（UI 內附設定指引） |
| v2（自動直傳） | `chrome.identity` OAuth 綁公司 Gmail → resumable upload 直傳所選資料夾（連結清單沿用，解析 folderId 即可） | 規劃中 |

註：其他免 OAuth 路線已評估並排除——Apps Script Web App 代理（POST 上限 ~50MB，影片過大）、匿名上傳連結（Drive 不提供）。

### 13.3 日曆串接評估（下一步）

- **實際起迄時間**：extension 已記錄 startedAt/endedAt（實際錄製時間），可由 AI Desktop 持 Calendar API 回寫日曆事件長度，extension 不需要 Calendar 權限。
- **與會者名單 / 會議簡報附件**：建議走 AI Desktop 的 Google Workspace 連接器（已有 OAuth），用 sidecar 的 meetingId + startedAt 對應到日曆事件後抓取 attendees 與 attachments，合併進會議分析。extension 維持零 Google 權限的輕量形態。
- 若未來要求 extension 自含此能力，再加 optional `identity` + calendar.readonly scope，沿用 Exporter 同樣的可插拔模式。
