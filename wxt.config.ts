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
    ],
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
