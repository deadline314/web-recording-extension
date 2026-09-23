# 會議提醒改為自動彈出的簡潔 popup

> 狀態：已定案，實作於 1.7.1
> 決策來源：2026-09-15 repo owner 需求與多輪討論（含 Chrome 實測；本文件保留被否決的方案與實測證據）

## 1. 需求

偵測到會議頁時，原本發的是系統通知（`chrome.notifications`，進 Windows 通知中心），使用者點通知回到
分頁後還要自己點工具列圖示。改成：

- 自動彈出一個**簡潔**的 popup，只做兩件事：提醒「你正在會議中」、引導「點右上角 BSOS Record 圖示開始錄影」。
- 不需要其他資訊（儲存位置、釘選說明、關閉按鈕都拿掉——repo owner 明確要求）。

## 2. 關鍵限制：自動彈出的 popup 不能錄影

`chrome.tabCapture` 只能在使用者「啟動」擴充功能之後呼叫：點工具列圖示、快捷鍵、右鍵選單。
「有使用者點擊」不夠——在網頁、自動彈出的 popup、側邊欄、獨立視窗裡點按鈕都不算。
這跟 `getDisplayMedia`（會跳分享選擇器的 API）只要求使用者手勢不同，網路上的說法常把兩者混為一談。

### 2.1 實測（Google Chrome 152.0.7977.84，獨立暫存 profile，最小測試擴充功能，每組至少跑兩次）

| 情境 | 畫面打得開 | `getMediaStreamId` |
| --- | --- | --- |
| **對照組**：點工具列圖示打開 popup（`Extensions.triggerAction`） | ✅ | ✅ 一載入就成功；按按鈕也成功 |
| background 偵測到會議 → `chrome.action.openPopup()`（無使用者手勢） | ✅ | ❌ 一載入、按按鈕都回 `Extension has not been invoked for the current page` |
| 自動彈出的 popup 開著時，使用者點工具列圖示 | ✅ 換成新 popup | ✅ |
| 網頁內按鈕（content script）→ background 擷取 | — | ❌ 同上錯誤 |
| 點圖示打開**側邊欄** → 側邊欄按鈕 | ✅ | ❌ 一載入、按按鈕都失敗 |
| `chrome.windows.create` 開 popup.html 獨立視窗 → 按鈕 | ✅ | ❌ 一載入、按按鈕都失敗 |
| 自動彈出的 popup 裡按「等同點圖示」按鈕 → `openPopup()` | ❌ `Could not find an active browser window` | — |
| 同上，帶 `windowId` | ❌ `Cannot show popup for an inactive window` | — |
| 同上，改交給 background：關掉 popup、視窗帶回前景、再 `openPopup` | ✅ 新 popup | ❌ 一載入、按錄影都失敗 |

補充觀察：

- 「啟動」授權跟著**分頁**走，保留到分頁換頁為止：同一分頁點過一次圖示後，任何擴充功能頁面擷取它都會成功。
  關鍵在有沒有點過圖示，不在按鈕放在哪裡。
- `openPopup()` 在 Chrome 152 **不需要**使用者手勢，但視窗必須在前景；5 次自動彈出有 1 次回
  `Failed to open popup`（剛好另一個 popup 才關掉）→ 必須保留系統通知當備援。
- 按鈕點擊以 CDP `Input.dispatchMouseEvent`（trusted input）送出；「一載入就擷取」的結果不依賴點擊，結論不受影響。
- 快捷鍵（`chrome.commands`）依文件同樣算啟動，但 CDP 送不了瀏覽器層級的快捷鍵，**未實測**。

### 2.2 被否決的方案

| 方案 | 否決理由 |
| --- | --- |
| 自動彈出的 popup 放「開始錄影」按鈕 | 按了一定失敗（2.1） |
| 自動彈出**原本的** popup，最上方加一行提醒 | 原本的錄影鈕按了一定失敗；停用又讓畫面變成「看得到但不能用」。repo owner 選擇簡潔提醒 |
| popup 裡放「等同點圖示」的按鈕 | 擴充功能沒有模擬點圖示的 API；`openPopup` 打開的仍不能錄（2.1） |
| 側邊欄常駐提醒 | 側邊欄連點圖示打開都不能錄（2.1） |
| 改用 `getDisplayMedia` | 每次跳分享選擇器、要再選分頁與勾音訊；錄製管線要從 offscreen 搬進頁面，改動大 |
| 快捷鍵一步開錄 | 可行但未實測；本次不做，保留為之後的選項 |

## 3. 定案行為

1. `tabs.onUpdated` 偵測到會議頁（規則不變：idle、提醒開啟、網址含任一 pattern、同分頁同 pattern 只提醒一次）。
2. 會議分頁是所在視窗的使用中分頁、而且視窗在前景 → background 寫入 session 旗標 `{tabId, at}`，呼叫
   `chrome.action.openPopup({ windowId })`。
3. popup 打開時讀出並**刪除**旗標；同一分頁且 10 秒內 → 顯示提醒畫面：品牌標誌、「你正在會議中」＋ⓘ（說明為什麼
   要點圖示）、引導框（擴充功能圖示＋「點擊右上角 BSOS Record 圖示開始錄影」＋右上箭頭）。沒有按鈕，點外面即關閉。
4. 使用者點工具列圖示 → 旗標已被取走 → 一般 popup，照常錄影。
5. 條件不成立或 `openPopup` 失敗 → 收回旗標、改發原本的系統通知（文案改為「點這則通知回到分頁，再點右上角圖示」）。
   點通知時把分頁與視窗帶回前景，同樣以提醒畫面打開 popup（開不出來就停在分頁上）。

### 3.1 為什麼用 session 旗標而不是 `action.setPopup`

`setPopup` 換 popup 網址是持久狀態，service worker 若在「設定」與「還原」之間被回收，這個分頁之後使用者自己點圖示
也會一直打開提醒畫面——等於錄不了影。session 旗標只用一次、有 10 秒 TTL，最壞情況只是過期。
判斷規則在 `src/shared/meetingReminder.ts`（純函式，`selfcheck` 第 19 組）。

### 3.2 相容性

- 設定 schema 不變（仍為 v4），不遷移；會議提醒開關與網址規則沿用。
- 新增權限：無（`notifications`、`tabs` 原本就有；`openPopup` 不需要權限）。
- 設定頁「會議錄影提醒」的 ⓘ 說明與系統通知文案同步更新，8 語系。

## 4. 驗證紀錄（2026-09-15，Google Chrome 152，實際建置的擴充功能）

- 會議頁在背景分頁載入 → 不彈 popup、發出系統通知、旗標為空。
- 會議頁在前景載入 → 自動彈出提醒畫面（標題「你正在會議中」、引導文案、無錄影按鈕、無設定齒輪），不發通知，旗標已被取走。
- 另一個前景會議頁 → 提醒畫面 → 點工具列圖示 → 新的一般 popup（錄影鈕可按）→ 按錄影 → 3 秒後計時器 00:03、REC 標記出現。
- 淺色＋繁中、深色＋英文各跑一次；提醒畫面高度 170～184px。
- `npm run compile` 0 錯誤；`npm run selfcheck` 19/19。

未驗證：實體滑鼠點工具列圖示（以 `Extensions.triggerAction` 模擬）、快捷鍵路徑；Edge 153 只驗證過
`openPopup` 與擷取限制（結果與 Chrome 相同），沒有跑實際建置的完整流程。
