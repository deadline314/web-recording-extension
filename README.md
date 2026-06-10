<div align="center">
  <img src="src/public/icon/capy-128.png" width="96" alt="Capyture" />

  <h1>Capyture</h1>

  <p>A calm capybara of a tab recorder for Chrome</p>
  <p>MP4 output · Meeting archive · Google Drive upload · Flat memory · 8 languages</p>

  <p><a href="docs/README.zh-TW.md">繁體中文</a></p>
</div>

---

## Overview

Capyture is a tab recording extension built around three priorities: stability, light weight, and files you can actually use. Recordings are streamed to disk while capturing, so memory usage stays flat regardless of duration; every failure mode (tab closed, browser crash, disk write error) has a recovery path, so recorded content is never lost.

Architecture notes live in [ARCHITECTURE.md](ARCHITECTURE.md), the roadmap in [TODO.md](TODO.md), and Google Drive setup in [SETUP-DRIVE.md](SETUP-DRIVE.md).

## Features

<img src="src/public/icon/capy-head.png" width="20" alt="" /> **Recording**

- One-click recording of the current tab, MP4 (H.264 + AAC) by default so editors and chat apps just work
- Optional HEVC, VP9, VP8 and AV1; unsupported formats are greyed out and fall back automatically at runtime
- Pause and resume, 3-second countdown (optional), keyboard shortcuts (Alt+Shift+S stop, Alt+Shift+P pause)
- The toolbar badge shows elapsed recording time (REC, 5m, 1h05) without opening the popup
- Adjustable resolution (720p / 1080p / 1440p), FPS (30 / 60) and bitrates, with a file size estimate

<img src="src/public/icon/capy-head.png" width="20" alt="" /> **Audio**

- Tab audio and microphone with independent toggles and gain (0-200%)
- Live volume meters as soon as the popup opens, for both sources
- Three microphone modes: Meeting (noise suppression + echo cancellation + auto gain), Natural (light noise suppression), Raw (untouched 48 kHz stereo); switching updates the meter instantly
- A confirmation guard when both audio sources are off, and a warning when the tab has no audio source

<img src="src/public/icon/capy-head.png" width="20" alt="" /> **Reliability**

- OPFS streaming writes with periodic durability checkpoints: flat memory, and a crash loses at most the last segment
- Auto-stop and save when the tab closes; heartbeat monitoring of the recording process; forced finalize on stop timeouts
- Every fatal error salvages data first, reports second; interrupted recordings show a one-click rescue banner
- A state machine guards the whole lifecycle, so double clicks and concurrent operations are simply rejected

<img src="src/public/icon/capy-head.png" width="20" alt="" /> **Meeting workflow (optional, off by default)**

- Reminder notification on Google Meet, Zoom, Teams and other meeting pages (URL list is configurable)
- Auto-archive into Downloads/Capyture/&lt;project&gt;/ with the meeting ID detected from the URL
- Optional .meta.json sidecar per recording for AI-driven analysis pipelines
- Up to 50 saved Google Drive folder links, with optional auto-open after saving for drag-and-drop upload
- Direct Google Drive upload: 8 MB chunks, resumable from the last received byte, exponential backoff, silent token refresh

<img src="src/public/icon/capy-head.png" width="20" alt="" /> **Interface**

- The main view holds only the record card and the audio card; everything else lives in the settings page
- Six themes (classic dark, capybara, light, ocean, forest, sakura) — the capybara theme comes with full visual extras
- Three font sizes; interface in English, Traditional and Simplified Chinese, Japanese, Spanish, Russian, Brazilian Portuguese and Korean, following the browser language by default

## Installation

### Build from source

```bash
npm install
npm run build
```

Open `chrome://extensions`, enable Developer mode, click "Load unpacked" and select the `.output/chrome-mv3` folder.

### Development

```bash
npm run dev      # development with HMR
npm run compile  # svelte-check type checking
npm run zip      # produce a store-ready zip
```

## Usage

1. Switch to the tab you want to record and click the Capyture toolbar icon
2. Adjust audio sources and gain as needed; the meters show live input
3. Click "Record this tab"; the popup can be closed without affecting the recording
4. Click "Stop & save" or press Alt+Shift+S; the video downloads automatically

Restricted pages (chrome:// and the Chrome Web Store) cannot be recorded; this is a browser-level security restriction.

## Google Drive integration

Drive features are off by default, and neither the source code nor the package contains any OAuth credentials. To enable:

1. Create your own OAuth Client ID following [SETUP-DRIVE.md](SETUP-DRIVE.md) (about ten minutes)
2. Open Settings, Meeting archive, "Drive connection (advanced)", switch it on and paste your Client ID
3. The Client ID is encrypted with AES-GCM, stored only on your device, and never displayed in full

A no-OAuth alternative: install Google Drive for desktop and sync the Downloads/Capyture folder; every archived recording uploads automatically.

## Privacy and permissions

All recordings stay on your machine. Apart from the Drive upload you explicitly enable, the extension sends nothing to any server and contains no tracking or analytics. See [PRIVACY.md](PRIVACY.md).

| Permission | Purpose |
|------------|---------|
| tabCapture | Capture the tab's audio and video |
| offscreen | Run the recording pipeline in the background |
| downloads | Save finished videos to the Downloads folder |
| storage | Settings and temporary recording data |
| tabs | Use the tab title as the default file name |
| notifications | Meeting page reminders |
| identity | Google Drive OAuth (feature off by default) |

## Architecture

WXT + Svelte 5 + TypeScript on Manifest V3. Capture uses tabCapture with an offscreen document and hardware-accelerated MediaRecorder; audio flows through a Web Audio pipeline; temporary storage streams into OPFS. The capture layer (CaptureAdapter), storage layer (StorageSink) and export layer (Exporter) are swappable interfaces, so adding a browser or a storage destination never touches the core. Full design notes in [ARCHITECTURE.md](ARCHITECTURE.md).

```
src/
├── entrypoints/   # background / offscreen / popup / mic-permission (thin shells)
├── core/          # pure logic: capture / audio / recording / storage / session / auth
├── messaging/     # type-safe cross-context message bus
└── shared/        # settings / i18n / secrets / logger / errors
```

## License

See [LICENSE](LICENSE).
