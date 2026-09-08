# 只錄音訊、不錄畫面（分頁影像開關 + `.m4a` 輸出）

> 狀態：已定案，實作於 1.7.0
> 決策來源：2026-08-31 設計訪談（本文件為訪談結論的整理，含被否決的方案與否決理由）

## 1. 需求

在既有的「分頁音訊 / 麥克風」兩個開關之上再加一個**分頁影像**開關，讓三個擷取來源
都可以獨立取消。當使用者關掉分頁影像、只留音訊來源時，輸出改成純音訊檔而不是無畫面
的影片檔；停止錄製時的 toast 顯示實際存下來的檔名。

核心情境是「會議只想留語音」——使用者不需要畫面，只需要一個能丟進轉錄流程的音檔，
而錄影檔的體積（1080p30 是 6 Mbps）對這個用途是純粹的浪費。

## 2. 名詞

| 名詞 | 定義 |
| --- | --- |
| 擷取來源 | 三個獨立開關之一：分頁影像、分頁音訊、麥克風 |
| 純音訊模式 | `video.enabled === false`，且至少一個音訊來源開啟 |
| 純麥克風模式 | 純音訊模式的子集：`tabAudio.enabled` 也是 false，完全不需要 `tabCapture` |
| 音訊容器 | 純音訊模式的輸出容器，`audio/mp4`（`.m4a`）或退化後的 `audio/webm` |

## 3. 為什麼不是 MP3

原始需求寫的是「儲存成 mp3 檔案」。實測後改為 `.m4a`，理由如下。

### 3.1 瀏覽器沒有 MP3 編碼器

在 Chrome 148 實測兩條原生路徑，全部封死：

```
MediaRecorder.isTypeSupported('audio/mpeg')  = false
MediaRecorder.isTypeSupported('audio/mp3')   = false
AudioEncoder  codec 'mp3'                    = supported: false   (WebCodecs)
AudioDecoder  codec 'mp3'                    = supported: true    (只有解碼)
```

Chrome 有 MP3 **解**碼器、沒有**編**碼器。Firefox 亦同。因此「輸出真正的 MP3」必然
需要第三方編碼器，不存在「換個 mimeType 就好」的做法。

### 3.2 被否決的方案

| 方案 | 否決理由 |
| --- | --- |
| **改副檔名**：存 AAC、檔名叫 `.mp3` | 技術上可行且已實測（`ffprobe` 與 Chrome 都靠內容嗅探，照樣播放），但檔案在說謊。Windows 內建播放器等依副檔名選 demuxer 的播放器可能打不開，而這種 bug 回報回來會是「你的擴充功能壞掉了」 |
| **打包 lamejs 輸出真 MP3** | 實測可行且成本比預期低（`@breezystack/lamejs` 67 KB gzip、42x realtime、常數記憶體、輸出經 `ffprobe` 驗證為合法 MP3）。否決原因是**授權**：LAME 及所有可用的 MP3 編碼器（Shine、Blade）皆為 LGPL，本專案為 MIT，引入需要「不 bundle、附授權全文、註明原始碼出處」的合規處理，為了一個副檔名不值得 |
| **錄完再轉檔** | 違反本專案「記憶體平坦」的核心設計。一小時 48 kHz 立體聲解成 PCM 約 1.4 GB，與 `OpfsSink` 的串流寫檔架構直接衝突 |

### 3.3 定案

輸出 `audio/mp4;codecs=mp4a.40.2`（AAC），副檔名 `.m4a`。零新增依賴、零授權問題，
且 `RecordingEngine` 完全不需要改動。

AI Desktop 後端已確認支援的 MIME 清單包含 `audio/mp4` 與 `audio/m4a`，轉錄流程不受影響。

## 4. 定案的行為

### 4.1 三個開關的組合

| 分頁影像 | 分頁音訊 | 麥克風 | 行為 |
| --- | --- | --- | --- |
| ✅ | ✅ / ⬜ | ✅ / ⬜ | 錄影（現況）。兩個音訊都關 = 無聲影片，維持既有的「按兩次確認」 |
| ⬜ | ✅ | ✅ / ⬜ | 純音訊模式，仍需 `tabCapture`（取分頁音訊） |
| ⬜ | ⬜ | ✅ | 純麥克風模式，**完全跳過** `tabCapture` |
| ⬜ | ⬜ | ⬜ | 「開始錄製」按鈕 disabled |

三個全關被 disabled 而不是沿用「按兩次確認」：無聲影片還是個檔案，空檔案不是。

### 4.2 預設值

新安裝：**分頁影像 ✅、分頁音訊 ✅、麥克風 ⬜**。

麥克風維持關閉，是刻意不跟「三個都預設勾選」一致。原因是 `mic.enabled: true` 加上
尚未授權的組合，會讓使用者第一次錄影就吃到 `MIC_FAILED` 降級提示——第一次使用就看到
錯誤訊息，代價高於「預設值一致」的整齊感。

既有使用者的設定完全不動。`video.enabled` 是新增欄位，`mergeWithDefaults` 會自動補上
`true`，因此舊安裝升級後行為與升級前一致，不需要 schema 遷移。

### 4.3 位元率

純音訊模式使用 **96 kbps 立體聲**（錄影模式維持既有的 192 kbps）。

維持立體聲而非強制單聲道：「純音訊」不等於「純人聲」，使用者可能是關掉畫面、只錄一個
分頁的音樂。AAC 96 kbps 對人聲綽綽有餘，對音樂也還在可聽範圍，而強制 mono 會直接毀掉
後者的用途。

不開放成使用者選項。本專案已經把畫質收斂成三段預設、把音訊位元率藏起來不給調，
再開一個音質下拉是走回頭路。

### 4.4 分頁生命週期

**錄製仍然綁定分頁**，包含純麥克風模式：該分頁被關閉即停止錄製並存檔
（`autoStopReason = 'TAB_CLOSED'`），與錄影模式的心智模型一致。

實作上分兩條路：

- 有分頁串流時（錄影模式、純音訊模式）：沿用既有的 track `ended` 事件，
  但監聽對象從「video track」改為「手上實際拿到的那條 track」——純音訊模式沒有
  video track，只有 audio track。
- 純麥克風模式：完全沒有分頁串流，改由 background 的 `chrome.tabs.onRemoved`
  觸發。這是新增的路徑（既有的 `onRemoved` listener 只負責清理會議提醒的去重集合）。

### 4.5 靜音自動停止

**不分模式，維持 5 分鐘**，`SILENCE` 常數與 `DETECTION_PRIORITY` 皆不變。

純麥克風模式下，既有的退化鏈（分頁不可用 → 退麥克風）會自動改用麥克風電平判定，
不需要任何特例分支。

已知代價：只錄麥克風時，使用者連續 5 分鐘不出聲會觸發自動停止。這被接受，因為
自動停止走的是完整的 finalize 路徑——檔案會**存下來**而不是遺失，使用者也會看到
「已 5 分鐘沒有聲音，錄影已自動結束並存檔」的說明。

### 4.6 存檔完成 toast

從固定字串「頁面儲存完成」改為 `{檔名} 儲存完成`，錄影與純音訊**共用同一套文案**。

不分成「影片儲存完成 / 音檔儲存完成」兩套：檔名的副檔名（`.mp4` / `.m4a`）本身就
說明了它是什麼，狀態詞再講一次是廢話，而且會讓需要翻譯的字串從 8 條變成 16 條。

檔名可能很長（分頁標題最多 40 字 + 時間戳），以單行 `text-overflow: ellipsis` 截斷，
完整檔名放在 `title` 屬性供 hover 檢視。

八個語系檔（en / es / ja / ko / pt_BR / ru / zh_CN / zh_TW）必須同步補齊。缺 key 會
fallback 到英文，造成畫面中英混雜。

### 4.7 畫質與格式的 UI

關閉分頁影像時，畫質與錄影格式兩個下拉**保留在畫面上但 disabled**，不隱藏。

隱藏會讓卡片在勾選 / 取消勾選時上下跳動。主畫面的分頁影像那一列另外以唯讀文字顯示
目前的「畫質 / 格式」，關閉時整列變灰。

## 5. 實作範圍

| 檔案 | 改動 |
| --- | --- |
| `core/session/types.ts` | `RecordingConfig` 新增 `video: { enabled: boolean }` |
| `shared/settings.ts` | 預設值新增 `video`，新增 `AUDIO_ONLY_BITRATE = 96_000` |
| `core/recording/codec.ts` | 新增音訊候選鏈與 `pickAudioMimeType()`；`fileExtensionFor` 新增 `m4a` |
| `core/capture/ChromeTabCapture.ts` | `acquireTabStream` 的 video constraint 改為條件式 |
| `core/session/RecordingSession.ts` | 純音訊分支：跳過 video track、跳過整個 tabCapture（純麥克風）、`ended` 監聽改掛實際拿到的 track、`patchMp4Duration` 放寬到 `audio/mp4` |
| `messaging/protocol.ts` | `streamId` 改為 `string \| null`（純麥克風模式沒有） |
| `entrypoints/background.ts` | 新增錄製分頁的 `tabs.onRemoved` 停止路徑；`streamId` 可為 null |
| `entrypoints/popup/App.svelte` | 分頁影像開關、開始鍵 disabled 條件、mimeType 分流、toast 檔名 |
| `shared/locales/*.ts`（8 檔） | 新增分頁影像相關字串，`savedToast` 改為帶參數 |

### 5.1 順帶修掉的既有問題

`MediaRecorder` 輸出的 `audio/mp4` 也是 fragmented MP4（實測 box 結構為
`ftyp / moov / moof / mdat`，與影片同一套），因此 `moov` 內 duration 為 0 的問題
——也就是 `mp4DurationPatch` 要解決的「Windows 內建播放器拖不動時間軸」——在音訊檔
上同樣存在。

`patchMp4Duration` 本身是通用的 MP4 box parser，直接適用；只有呼叫點寫死了
`mimeType.startsWith('video/mp4')`，放寬到同時涵蓋 `audio/mp4` 即可。

## 6. 明確不做

- 不提供 MP3 輸出（理由見 §3）
- 不開放音訊位元率 / 聲道數的使用者設定（理由見 §4.3）
- 不為純音訊模式做獨立的靜音逾時常數（理由見 §4.5）
- 不拆分影片 / 音訊兩套 toast 文案（理由見 §4.6）
- 純麥克風模式不解除分頁綁定（理由見 §4.4）
