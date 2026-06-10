/**
 * 麥克風授權頁。
 * popup 無法顯示權限對話框（Chrome 限制），因此在這個完整分頁中請求一次
 * getUserMedia；授權屬於 extension origin，之後 offscreen / popup 都能直接使用。
 */
import { setLocale, t } from '@/shared/i18n';
import { loadSettings } from '@/shared/settings';

const statusEl = document.getElementById('status')!;
const headingEl = document.getElementById('heading')!;
const retryBtn = document.getElementById('retry') as HTMLButtonElement;

async function applyLocale(): Promise<void> {
  try {
    setLocale((await loadSettings()).ui.language);
  } catch {
    /* 用自動偵測 */
  }
  document.title = t('mpTitle');
  headingEl.textContent = t('mpHeading');
  retryBtn.textContent = t('mpRetry');
}
void applyLocale();

async function request(): Promise<void> {
  statusEl.textContent = t('mpWaiting');
  statusEl.className = '';
  retryBtn.hidden = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop(); // 只要權限，不需要串流
    statusEl.textContent = t('mpGranted');
    statusEl.className = 'ok';
    setTimeout(() => window.close(), 1500);
  } catch (e) {
    const denied = e instanceof DOMException && e.name === 'NotAllowedError';
    statusEl.innerHTML = denied ? t('mpDenied') : t('mpFail', e instanceof Error ? e.message : String(e));
    statusEl.className = 'err';
    retryBtn.hidden = false;
  }
}

retryBtn.addEventListener('click', () => void request());
void request();
