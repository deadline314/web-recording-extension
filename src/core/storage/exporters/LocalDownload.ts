/**
 * 本機下載 exporter（在 background 執行）。
 * 容錯：下載 interrupted / 被取消 → throw EXPORT_FAILED，OPFS 原檔保留可重試。
 */
import { AppError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import type { Exporter, ExportInput, ExportResult } from './Exporter';

const log = createLogger('export-local');

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export class LocalDownloadExporter implements Exporter {
  readonly id = 'local' as const;

  async export(input: ExportInput, opts: { askWhereToSave: boolean }): Promise<ExportResult> {
    let downloadId: number;
    try {
      downloadId = await chrome.downloads.download({
        url: input.blobUrl,
        filename: input.fileName,
        saveAs: opts.askWhereToSave,
      });
    } catch (e) {
      throw new AppError('EXPORT_FAILED', e instanceof Error ? e.message : String(e));
    }
    await this.#waitForCompletion(downloadId);
    log.info('download complete:', input.fileName);
    return { destination: '本機下載' };
  }

  #waitForCompletion(downloadId: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        chrome.downloads.onChanged.removeListener(listener);
        clearTimeout(timer);
        fn();
      };

      const listener = (delta: chrome.downloads.DownloadDelta) => {
        if (delta.id !== downloadId) return;
        if (delta.state?.current === 'complete') settle(resolve);
        if (delta.state?.current === 'interrupted') {
          settle(() => reject(new AppError('EXPORT_FAILED', `download interrupted: ${delta.error?.current ?? ''}`)));
        }
      };

      const timer = setTimeout(
        () => settle(() => reject(new AppError('TIMEOUT', 'download did not finish in time'))),
        DOWNLOAD_TIMEOUT_MS,
      );

      chrome.downloads.onChanged.addListener(listener);

      // 容錯：監聽器掛上前就完成的 race —— 先查一次現況
      chrome.downloads
        .search({ id: downloadId })
        .then((items) => {
          const item = items[0];
          if (item?.state === 'complete') settle(resolve);
          if (item?.state === 'interrupted') {
            settle(() => reject(new AppError('EXPORT_FAILED', `download interrupted: ${item.error ?? ''}`)));
          }
        })
        .catch(() => {});
    });
  }
}
