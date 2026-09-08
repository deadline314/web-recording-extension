/**
 * Chrome Web Store 素材產生器。
 *
 * 直接沿用 popup 的真實 CSS（build 時從 App.svelte 抽出成 popup.css），
 * 用靜態 markup 重現目前介面，再用 headless Chrome 截成精確尺寸的 PNG。
 *
 * 用法：node store-assets/generator/build.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const OUT = resolve(HERE, '..', 'generated');
const TMP = join(HERE, '.tmp');

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].find((p) => existsSync(p));
if (!CHROME) throw new Error('找不到 chrome.exe');

// ── popup 的真實 CSS 與 SVG symbol 定義，直接從原始碼抽 ──────────────
const APP = readFileSync(join(ROOT, 'src/entrypoints/popup/App.svelte'), 'utf8');
const POPUP_CSS = APP.slice(APP.indexOf('<style>') + 7, APP.lastIndexOf('</style>')).replace(
  ':global(body)',
  'body',
);
const SYMBOLS = APP.slice(
  APP.indexOf('<svg width="0" height="0"'),
  APP.indexOf('</svg>', APP.indexOf('<svg width="0" height="0"')) + 6,
);
const IMG = pathToFileURL(join(ROOT, 'src/public/img')).href;
const ICON = pathToFileURL(join(ROOT, 'src/public/icon')).href;

const REC_SVG = `<svg role="img" aria-label="REC" viewBox="0 0 52.6 22.42"><g><rect fill="none" stroke="currentColor" stroke-width="1.36" x=".68" y=".68" width="51.25" height="21.06" rx="10.53" ry="10.53"></rect><path fill="currentColor" d="M9.65,16.18V6.28c0-.19.09-.28.27-.28h3.26c2.7,0,3.87.7,3.87,2.98,0,1.38-.8,2.38-1.94,2.73-.13.03-.19.06-.19.14,0,.05.02.08.08.17l2.49,3.96c.13.19.14.25.14.33s-.06.14-.19.14h-2.07c-.17,0-.3-.06-.38-.2l-2.27-3.9c-.08-.13-.13-.17-.3-.17h-.33c-.11,0-.16.05-.16.16v3.85c0,.19-.09.27-.28.27h-1.74c-.17,0-.27-.08-.27-.27ZM12.88,10.62c1.08,0,1.79-.5,1.79-1.63s-.55-1.57-1.74-1.57h-.78c-.11,0-.17.06-.17.19v2.84c0,.13.06.17.17.17h.74Z"></path><path fill="currentColor" d="M19.41,16.18V6.28c0-.2.08-.28.27-.28h5.91c.2,0,.28.08.28.27v1.19c0,.19-.08.27-.28.27h-3.64c-.11,0-.17.05-.17.19v2.1c0,.13.06.19.17.19h2.9c.19,0,.27.08.27.25v1.19c0,.19-.08.27-.27.27h-2.9c-.11,0-.17.06-.17.19v2.43c0,.14.06.2.19.2h3.95c.2,0,.25.1.25.28v1.19c0,.17-.05.25-.25.25h-6.24c-.19,0-.27-.08-.27-.27Z"></path><path fill="currentColor" d="M27.49,11.4c0-3.54,1.86-5.62,5.56-5.62.8,0,1.6.16,2.24.39.34.13.41.22.41.5v1.21c0,.24-.05.31-.22.31-.25,0-1.07-.66-2.38-.66-1.93,0-3.17,1.25-3.17,3.78,0,2.26,1.1,3.59,3.17,3.59,1.49,0,2.1-.69,2.41-.69.14,0,.19.09.19.24v1.19c0,.31-.11.45-.56.64-.53.22-1.46.36-2.46.36-3.53,0-5.19-2.07-5.19-5.23Z"></path><circle fill="currentColor" cx="41.93" cy="11.51" r="2.36"></circle></g></svg>`;

// ── 文案 ────────────────────────────────────────────────────────────
const L = {
  zh_TW: {
    currentTab: '目前所在分頁',
    tabTitle: 'Q3 產品規劃會議 — Google Meet',
    startRecord: '開始錄製此分頁',
    pause: '暫停',
    stopSave: '停止並存檔',
    saveLoc: '儲存位置：',
    destName: 'Google Drive',
    destTail: ' / Capyture 會議紀錄',
    audio: '音訊',
    tabAudio: '分頁音訊',
    mic: '麥克風',
    recent: '最近錄製',
    recentHint: '只保留最近 5 筆。雲端錄影會開啟 Drive 連結，本機錄影開啟下載資料夾。',
    settings: '設定',
    storageLoc: '儲存位置',
    micDevice: '麥克風裝置',
    theme: '主題',
    language: '語言',
    themeSystem: '跟隨系統',
    langAuto: '自動（繁體中文）',
    conn: '連線設定',
    connOn: 'Google Drive 已連線',
    drivePath: 'Google Drive / Capyture 會議紀錄',
    saved: '已儲存 …r8kq',
    longAuth: '長效授權已啟用',
    disconnect: '解除連線',
    revoke: '解除授權',
    archiveFolder: '歸檔資料夾',
    newFolder: '＋ 新增資料夾名稱',
    create: '建立',
    recSettings: '錄製設定',
    silenceBanner: '分頁已靜音 5 分鐘，錄影已自動結束並存檔。',
    gotIt: '知道了',
    // frame 文案
    f1t: '一鍵錄下這個分頁',
    f1s: '不用選視窗、不用裝軟體。開啟 popup，按下去就開始。',
    f2t: '錄製中一目了然',
    f2s: '時間、檔案大小、暫停與存檔，全部在同一個畫面。',
    f3t: '分頁音訊與麥克風分開控制',
    f3s: '各自開關、各自音量，錄完不會發現整支是無聲的。',
    f4t: '直接存進 Google Drive',
    f4s: '自己的 OAuth Client ID，加密後只留在你的電腦上。',
    f5t: '忘了按停止也沒關係',
    f5s: '分頁連續靜音 5 分鐘，自動結束並完整存檔。',
    tag: '穩定、輕量、檔案拿得出去的分頁錄影',
    bullets: 'MP4 輸出・Drive 直傳・平坦記憶體・零追蹤',
  },
  en: {
    currentTab: 'Current tab',
    tabTitle: 'Q3 Product Planning — Google Meet',
    startRecord: 'Record this tab',
    pause: 'Pause',
    stopSave: 'Stop & save',
    saveLoc: 'Save location:',
    destName: 'Google Drive',
    destTail: ' / Capyture Meetings',
    audio: 'Audio',
    tabAudio: 'Tab audio',
    mic: 'Microphone',
    recent: 'Recent recordings',
    recentHint:
      'Keeps the last 5 recordings. Cloud ones open their Drive link; local ones open the downloads folder.',
    settings: 'Settings',
    storageLoc: 'Save location',
    micDevice: 'Microphone device',
    theme: 'Theme',
    language: 'Language',
    themeSystem: 'Follow system',
    langAuto: 'Auto (English)',
    conn: 'Connections',
    connOn: 'Google Drive connected',
    drivePath: 'Google Drive / Capyture Meetings',
    saved: 'Saved …r8kq',
    longAuth: 'Long-lived authorization active',
    disconnect: 'Disconnect',
    revoke: 'Revoke',
    archiveFolder: 'Archive folder',
    newFolder: '＋ New folder name',
    create: 'Create',
    recSettings: 'Recording settings',
    silenceBanner: 'No sound for 5 minutes — the recording stopped and was saved automatically.',
    gotIt: 'Got it',
    f1t: 'Record this tab in one click',
    f1s: 'No window picker, no install. Open the popup and press record.',
    f2t: 'Everything you need while recording',
    f2s: 'Timer, file size, pause and save — all on one screen.',
    f3t: 'Tab audio and mic, controlled separately',
    f3s: 'Own switch, own gain. Never end a meeting with a silent file.',
    f4t: 'Straight into Google Drive',
    f4s: 'Your own OAuth Client ID, encrypted and kept on your device.',
    f5t: 'Forgot to press stop?',
    f5s: 'Five minutes of silence ends the recording and saves it in full.',
    tag: 'A tab recorder that is stable, light, and gives you usable files',
    bullets: 'MP4 output · Drive upload · Flat memory · Zero tracking',
  },
};

// ── popup 片段 ───────────────────────────────────────────────────────
const tip = (right = false) =>
  `<button type="button" class="tip${right ? ' right' : ''}"><svg class="info" width="12" height="12"><use href="#cap-info"></use></svg></button>`;

const header = (t, theme, rec = false) => `
  <header class="app-header">
    <img class="brand-logo" src="${IMG}/${theme === 'dark' ? 'bsos_record_dark.svg' : 'bsos_record.svg'}" alt="BSOS RECORD" />
    <span class="spacer"></span>
    ${rec ? `<span class="rec-badge">${REC_SVG}</span>` : ''}
    <button class="icon-btn"><svg class="ico" width="16" height="16"><use href="#cap-settings"></use></svg></button>
  </header>`;

const currentTab = (t) => `
  <div class="current-tab">
    <p class="block-label">${t.currentTab}</p>
    <span class="tab-title">${t.tabTitle}</span>
  </div>`;

const saveLoc = (t) => `
  <div class="save-loc">
    <p class="save-loc-text">${t.saveLoc}<span class="dest-name">${t.destName}</span>${t.destTail}</p>
  </div>`;

const audioCard = (t, { tabGain = 1, micGain = 0.8, micOn = true, live = false } = {}) => `
  <section class="card vis">
    <div class="card-head"><span class="card-title">${t.audio}</span>${tip()}</div>
    <div class="audio-group">
      <div class="audio-row">
        <label class="toggle">
          <input type="checkbox" checked />
          <span class="box"><svg class="tick" width="11" height="11"><use href="#cap-check"></use></svg></span>
          ${t.tabAudio}
        </label>
        <svg class="src-icon${live ? ' live rec' : ''}" width="16" height="16"><use href="#cap-volume"></use></svg>
      </div>
      <div class="vol-row">
        <input class="slider" type="range" min="0" max="2" step="0.05" value="${tabGain}" />
        <span class="gain-val">${Math.round(tabGain * 100)}%</span>
      </div>
    </div>
    <div class="audio-group">
      <div class="audio-row">
        <label class="toggle">
          <input type="checkbox" ${micOn ? 'checked' : ''} />
          <span class="box"><svg class="tick" width="11" height="11"><use href="#cap-check"></use></svg></span>
          ${t.mic}
        </label>
        <svg class="src-icon${live && micOn ? ' live rec' : ''}${micOn ? '' : ' off'}" width="16" height="16"><use href="#cap-mic"></use></svg>
      </div>
      <div class="vol-row${micOn ? '' : ' muted-block'}">
        <input class="slider" type="range" min="0" max="2" step="0.05" value="${micGain}" ${micOn ? '' : 'disabled'} />
        <span class="gain-val">${Math.round(micGain * 100)}%</span>
      </div>
    </div>
  </section>`;

const recentBlock = (t, open = false) => `
  <div class="recent">
    <button class="recent-toggle"><span class="card-title">${t.recent}</span>
      <span class="chev${open ? ' open' : ''}"><svg class="ico thick" width="14" height="14"><use href="#cap-chevron"></use></svg></span>
    </button>
    ${
      open
        ? `<div class="recent-list">
      <div class="recent-item"><button class="recent-name">${t.tabTitle.split(' —')[0]}-20260828-1032.mp4</button><span class="recent-meta">Drive · 412 MB</span></div>
      <div class="recent-item"><button class="recent-name">Design Review-20260827-1504.mp4</button><span class="recent-meta">Drive · 288 MB</span></div>
      <div class="recent-item"><button class="recent-name">1on1-20260826-0930.mp4</button><span class="recent-meta">${t.destName === 'Google Drive' ? 'Drive' : 'Drive'} · 96 MB</span></div>
      <p class="hint">${t.recentHint}</p>
    </div>`
        : ''
    }
  </div>`;

const dd = (label) => `
  <div class="dd">
    <button class="dd-btn">${label}</button>
    <span class="dd-chev"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 10l6 5 6-5"></path></svg></span>
  </div>`;

/** 主畫面 — idle */
const viewIdle = (t, theme) => `
${header(t, theme)}
${currentTab(t)}
<div class="record-wrap">
  <button class="btn primary pill record"><span class="rec-dot"></span>${t.startRecord}</button>
</div>
${saveLoc(t)}
${audioCard(t)}
${recentBlock(t)}`;

/** 主畫面 — 錄製中 */
const viewRecording = (t, theme) => `
${header(t, theme, true)}
${currentTab(t)}
<div class="rec-block">
  <div class="stats">
    <span class="timer">00:42:17</span>
    <span class="stats-right"><span class="size">1.2 GB</span>${tip(true)}</span>
  </div>
  <div class="controls">
    <button class="btn outline pill md"><svg class="ico" width="14" height="14"><use href="#cap-pause"></use></svg>${t.pause}</button>
    <button class="btn primary pill md grow"><svg class="ico" width="14" height="14"><use href="#cap-save"></use></svg>${t.stopSave}</button>
  </div>
</div>
${saveLoc(t)}
${audioCard(t, { live: true, tabGain: 1.1, micGain: 0.85 })}
${recentBlock(t)}`;

/** 主畫面 — 音訊展開（麥克風關閉示意） */
const viewAudio = (t, theme) => `
${header(t, theme, true)}
${currentTab(t)}
<div class="rec-block">
  <div class="stats">
    <span class="timer">00:12:04</span>
    <span class="stats-right"><span class="size">340 MB</span>${tip(true)}</span>
  </div>
  <div class="controls">
    <button class="btn outline pill md"><svg class="ico" width="14" height="14"><use href="#cap-pause"></use></svg>${t.pause}</button>
    <button class="btn primary pill md grow"><svg class="ico" width="14" height="14"><use href="#cap-save"></use></svg>${t.stopSave}</button>
  </div>
</div>
${saveLoc(t)}
${audioCard(t, { live: true, micOn: false, tabGain: 1.35, micGain: 0 })}
${recentBlock(t, true)}`;

/** 主畫面 — 靜音自動結束提示 */
const viewSilence = (t, theme) => `
${header(t, theme)}
<div class="banner dismissible warn"><span>${t.silenceBanner}</span><button class="link">${t.gotIt}</button></div>
${currentTab(t)}
<div class="record-wrap">
  <button class="btn primary pill record"><span class="rec-dot"></span>${t.startRecord}</button>
</div>
${saveLoc(t)}
${audioCard(t)}
${recentBlock(t, true)}`;

/** 設定頁 — 連線設定展開 */
const viewSettings = (t, theme) => `
<header class="app-header">
  <button class="icon-btn"><svg class="ico" width="16" height="16"><use href="#cap-arrow-left"></use></svg></button>
  <h1>${t.settings}</h1><span class="spacer"></span>
</header>
<div class="prefs">
  <div class="field">
    <p class="field-label">${t.storageLoc}${tip()}</p>
    ${dd(t.destName)}
    <p class="path-info">${t.drivePath}</p>
  </div>
  <div class="field">
    <p class="field-label">${t.micDevice}${tip()}</p>
    ${dd('MacBook Pro Microphone')}
  </div>
  <div class="field">
    <p class="field-label">${t.theme}${tip()}</p>
    ${dd(t.themeSystem)}
  </div>
  <div class="field">
    <p class="field-label">${t.language}${tip()}</p>
    ${dd(t.langAuto)}
  </div>
</div>
<section class="card accordion vis">
  <button class="acc-head"><span class="acc-title">${t.conn}</span>
    <span class="chev open"><svg class="ico thick" width="14" height="14"><use href="#cap-chevron"></use></svg></span>
  </button>
  <div class="acc-body">
    <div class="conn-tabs">
      <button class="conn-tab active">Google Drive</button>
      <button class="conn-tab">AI Desktop</button>
    </div>
    <div class="pill-row">
      <span class="conn-pill on"><span class="pill-dot"></span>${t.connOn}</span>
    </div>
    <div class="field">
      <p class="field-label">Client ID${tip(true)}</p>
      <div class="cred-row">
        <span class="saved-chip"><svg class="ok-tick" width="14" height="14"><use href="#cap-check"></use></svg><span class="ellip">${t.saved}</span></span>
        <button class="btn ghost sm">${t.disconnect}</button>
      </div>
    </div>
    <div class="field">
      <p class="field-label">Client Secret (Optional)${tip(true)}</p>
      <div class="cred-row">
        <span class="saved-chip"><svg class="ok-tick" width="14" height="14"><use href="#cap-check"></use></svg><span class="ellip">${t.longAuth}</span></span>
        <button class="btn ghost sm">${t.revoke}</button>
      </div>
    </div>
    <div class="field">
      <p class="field-label">${t.archiveFolder}${tip(true)}</p>
      ${dd(t.destTail.replace(' / ', ''))}
      <div class="cred-row">
        <input class="text pill-input" placeholder="${t.newFolder}" />
        <button class="btn outline sm">${t.create}</button>
      </div>
    </div>
  </div>
</section>
<section class="card accordion vis">
  <button class="acc-head"><span class="acc-title">${t.recSettings}</span>
    <span class="chev"><svg class="ico thick" width="14" height="14"><use href="#cap-chevron"></use></svg></span>
  </button>
</section>`;

const VIEWS = {
  idle: viewIdle,
  recording: viewRecording,
  audio: viewAudio,
  silence: viewSilence,
  settings: viewSettings,
};

const popup = (view, t, theme) =>
  `<main data-theme="${theme}">${SYMBOLS}${VIEWS[view](t, theme)}</main>`;

// ── 版面 ────────────────────────────────────────────────────────────
const FRAME_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; overflow: hidden; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans TC',
      'Microsoft JhengHei', system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .frame { position: relative; overflow: hidden; }
  .frame.light { background: #f4f4f5; color: #27272a; }
  .frame.dark  { background: #101013; color: #fafafa; }
  /* 背景：極淡的品牌紅光暈，避免整張死白 */
  .frame::before {
    content: ''; position: absolute; inset: 0;
    background: radial-gradient(120% 90% at 88% 12%, rgba(255,49,49,.16), transparent 60%);
  }
  .frame.dark::before {
    background: radial-gradient(120% 90% at 88% 12%, rgba(255,49,49,.24), transparent 62%);
  }
  .copy { position: absolute; z-index: 2; top: 50%; transform: translateY(-50%); }
  .copy h2 { margin: 0 0 18px; font-size: 44px; line-height: 1.2; letter-spacing: -.5px; font-weight: 800; }
  .copy p  { margin: 0; font-size: 20px; line-height: 1.6; opacity: .72; }
  .kicker {
    display: inline-flex; align-items: center; gap: 8px; margin-bottom: 20px;
    font-size: 13px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase;
    color: #ff3131;
  }
  .kicker .dot { width: 9px; height: 9px; border-radius: 50%; background: #ff3131; }
  .shot {
    position: absolute; z-index: 2; top: 50%; right: 88px;
    transform-origin: right center; transform: translateY(-50%);
  }
  .shot main {
    border-radius: 16px;
    box-shadow: 0 30px 70px rgba(0,0,0,.26), 0 4px 14px rgba(0,0,0,.12);
  }
  .frame.dark .shot main { box-shadow: 0 30px 70px rgba(0,0,0,.6), 0 0 0 1px #3f3f46; }
  .brandline { display: flex; align-items: center; gap: 14px; }
  .brandline img.mark { width: 48px; height: 48px; border-radius: 11px; }
  .brandline .name { font-size: 30px; font-weight: 800; letter-spacing: -.4px; }
`;

/** 依實際內容高度自動縮放 popup，避免超出畫布 */
const FIT = (frameH, max) => `<script>
  (function () {
    var s = document.querySelector('.shot');
    if (!s) return;
    var m = s.querySelector('main');
    var k = Math.min(${max}, (${frameH} - 80) / m.offsetHeight);
    s.style.transform = 'translateY(-50%) scale(' + k + ')';
  })();
<\/script>`;

const page = (w, h, body, extra = '') => `<!doctype html><html><head><meta charset="utf-8">
<style>${POPUP_CSS}</style><style>${FRAME_CSS}
  html, body { width: ${w}px; height: ${h}px; }
  .frame { width: ${w}px; height: ${h}px; }
  ${extra}
</style></head><body>${body}</body></html>`;

/** 1280x800 螢幕截圖：左文右圖 */
const screenshot = (view, t, theme, title, sub, max = 1.45) =>
  page(
    1280,
    800,
    `<div class="frame ${theme}">
      <div class="copy" style="left:84px;width:440px">
        <span class="kicker"><span class="dot"></span>Capyture</span>
        <h2>${title}</h2>
        <p>${sub}</p>
      </div>
      <div class="shot">${popup(view, t, theme)}</div>
    </div>${FIT(800, max)}`,
  );

/** 440x280 小型宣傳圖塊 */
const smallPromo = (t, theme) =>
  page(
    440,
    280,
    `<div class="frame ${theme}" style="display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center">
      <img class="mark" src="${ICON}/128.png" style="width:64px;height:64px;border-radius:14px;position:relative;z-index:2" />
      <div style="position:relative;z-index:2;margin-top:14px;font-size:30px;font-weight:800;letter-spacing:-.4px">Capyture</div>
      <div style="position:relative;z-index:2;margin-top:8px;font-size:13px;line-height:1.5;opacity:.7;max-width:330px">${t.tag}</div>
      <div style="position:relative;z-index:2;margin-top:14px;font-size:11px;font-weight:700;letter-spacing:.06em;color:#ff3131">${t.bullets}</div>
    </div>`,
  );

/** 1400x560 跑馬燈宣傳圖塊 */
const marquee = (t, theme) =>
  page(
    1400,
    560,
    `<div class="frame ${theme}">
      <div class="copy" style="left:96px;width:620px">
        <div class="brandline" style="margin-bottom:24px">
          <img class="mark" src="${ICON}/128.png" />
          <span class="name">Capyture</span>
        </div>
        <h2 style="font-size:48px">${t.f1t}</h2>
        <p style="max-width:22em">${t.tag}</p>
        <div style="margin-top:22px;font-size:15px;font-weight:700;letter-spacing:.05em;color:#ff3131">${t.bullets}</div>
      </div>
      <div class="shot" style="right:110px">${popup('recording', t, theme)}</div>
    </div>${FIT(560, 1.05)}`,
  );

// ── 產生 ────────────────────────────────────────────────────────────
const jobs = [];
for (const [loc, t] of Object.entries(L)) {
  for (const theme of ['light', 'dark']) {
    const p = `${loc}/${theme}`;
    jobs.push(
      [`screenshots/${p}/1-record.png`, 1280, 800, screenshot('idle', t, theme, t.f1t, t.f1s)],
      [`screenshots/${p}/2-recording.png`, 1280, 800, screenshot('recording', t, theme, t.f2t, t.f2s)],
      [`screenshots/${p}/3-audio.png`, 1280, 800, screenshot('audio', t, theme, t.f3t, t.f3s)],
      [`screenshots/${p}/4-drive.png`, 1280, 800, screenshot('settings', t, theme, t.f4t, t.f4s)],
      [`screenshots/${p}/5-silence.png`, 1280, 800, screenshot('silence', t, theme, t.f5t, t.f5s)],
      [`promo/${p}/small-440x280.png`, 440, 280, smallPromo(t, theme)],
      [`promo/${p}/marquee-1400x560.png`, 1400, 560, marquee(t, theme)],
    );
  }
}

mkdirSync(TMP, { recursive: true });
// 檔名固定，直接覆蓋即可；不刪整包，避免 Windows 上被檔案總管／預覽鎖住而 EPERM

for (const [rel, w, h, html] of jobs) {
  const dest = join(OUT, rel);
  mkdirSync(dirname(dest), { recursive: true });
  const src = join(TMP, 'p.html');
  writeFileSync(src, html, 'utf8');
  execFileSync(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--default-background-color=ffffffff',
      `--user-data-dir=${join(TMP, 'profile')}`,
      `--window-size=${w},${h}`,
      `--screenshot=${dest}`,
      pathToFileURL(src).href,
    ],
    { stdio: 'ignore' },
  );
  const bytes = existsSync(dest) ? readFileSync(dest).length : 0;
  console.log(`${bytes ? 'ok  ' : 'FAIL'} ${rel} (${bytes} bytes)`);
}

// 商店圖示候選：現行工具列品牌標 + 舊版水豚吉祥物
mkdirSync(join(OUT, 'icon'), { recursive: true });
copyFileSync(join(ROOT, 'src/public/icon/128.png'), join(OUT, 'icon/128-brand-r.png'));
copyFileSync(join(ROOT, 'src/public/icon/capy-128.png'), join(OUT, 'icon/128-capybara.png'));
console.log('ok   icon/128-brand-r.png, icon/128-capybara.png');

rmSync(TMP, { recursive: true, force: true });
console.log(`\n輸出：${OUT}`);
