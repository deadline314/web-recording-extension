import { defineConfig } from 'wxt';
import { DRIVE_CLIENT_ID, DRIVE_SCOPES } from './drive.config';

export default defineConfig({
  modules: ['@wxt-dev/module-svelte'],
  srcDir: 'src',
  publicDir: 'src/public',
  manifest: {
    name: '__MSG_extName__',
    description: '__MSG_extDesc__',
    default_locale: 'en',
    permissions: [
      'tabCapture',
      'offscreen',
      'downloads',
      'storage',
      'tabs',
      'notifications',
      'identity',
      'identity.email',
      // periodic background retry of failed AI Desktop ingest callbacks
      'alarms',
    ],
    // AI Desktop 串接：後端網址由使用者在設定頁填入，build 時無法得知，
    // 因此用 optional host permission——按「連線」時才針對該網址請求授權（一次）。
    // 這只是「允許請求」的範圍，安裝時不會授予任何網站權限；
    // http 也放行以支援 localhost／區網 IP 的開發測試。
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    ...(DRIVE_CLIENT_ID.startsWith('REPLACE')
      ? {}
      : { oauth2: { client_id: DRIVE_CLIENT_ID, scopes: [...DRIVE_SCOPES] } }),
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
    commands: {
      'stop-recording': {
        suggested_key: { default: 'Alt+Shift+S' },
        description: '__MSG_cmdStop__',
      },
      'pause-resume': {
        suggested_key: { default: 'Alt+Shift+P' },
        description: '__MSG_cmdPause__',
      },
    },
  },
});
