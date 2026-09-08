# Chrome Web Store 素材（v1.6.0 介面）

由 `node store-assets/generator/build.mjs` 產生。畫面直接沿用 popup 的真實 CSS
（build 時從 `src/entrypoints/popup/App.svelte` 抽出），所以介面改版後重跑一次即可更新。

全部為 24-bit PNG（PNG color type 2，無 alpha），符合商店規範。

## 挑選方式

每組素材都有 `zh_TW`／`en` × `light`／`dark` 四種版本，挑一組貼上去即可。

- 本地化資產（繁中）→ `zh_TW/`
- 通用資產（英文）→ `en/`

## 內容

| 商店欄位 | 檔案 | 尺寸 |
| --- | --- | --- |
| 商店圖示 | `icon/128-brand-r.png`（現行工具列品牌標）<br>`icon/128-capybara.png`（舊版水豚吉祥物） | 128×128 |
| 螢幕截圖 1 | `screenshots/<locale>/<theme>/1-record.png` — 一鍵錄製 | 1280×800 |
| 螢幕截圖 2 | `screenshots/<locale>/<theme>/2-recording.png` — 錄製中畫面 | 1280×800 |
| 螢幕截圖 3 | `screenshots/<locale>/<theme>/3-audio.png` — 分頁音訊／麥克風分開控制 | 1280×800 |
| 螢幕截圖 4 | `screenshots/<locale>/<theme>/4-drive.png` — Google Drive 連線設定 | 1280×800 |
| 螢幕截圖 5 | `screenshots/<locale>/<theme>/5-silence.png` — 靜音自動結束 | 1280×800 |
| 小型宣傳圖塊 | `promo/<locale>/<theme>/small-440x280.png` | 440×280 |
| 跑馬燈宣傳圖塊 | `promo/<locale>/<theme>/marquee-1400x560.png` | 1400×560 |

`<locale>` = `zh_TW` \| `en`，`<theme>` = `light` \| `dark`。

## 建議組合

- 商店圖示：`icon/128-brand-r.png`（與工具列圖示一致，使用者裝完看到的是同一個標）
- 截圖：同一 locale 固定用同一個 theme，1 → 5 依序排。淺色版在商店列表上比較搶眼。
