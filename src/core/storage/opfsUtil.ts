/**
 * OPFS 共用工具：孤兒檔掃描/刪除、配額檢查。
 * 同時可在 service worker 與 offscreen 使用（OPFS 為同 origin 共享）。
 */
import type { OrphanFile } from '@/core/session/types';
import { AppError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';

const log = createLogger('opfsUtil');

export const RECORDINGS_DIR = 'recordings';

/** 開錄前最低可用空間（bytes） */
const MIN_FREE_BYTES = 200 * 1024 * 1024; // 200MB

async function getRecordingsDir(create = false): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(RECORDINGS_DIR, { create });
  } catch {
    return null;
  }
}

/** 列出所有暫存錄影檔（排除進行中的 activeFileName） */
export async function listRecordingFiles(activeFileName?: string | null): Promise<OrphanFile[]> {
  const dir = await getRecordingsDir(false);
  if (!dir) return [];
  const out: OrphanFile[] = [];
  try {
    for await (const [name, handle] of dir as unknown as AsyncIterable<
      [string, FileSystemHandle]
    >) {
      if (handle.kind !== 'file') continue;
      // Chrome createWritable() 的暫存交換檔（.crswap）：不是錄影內容，
      // 不列為孤兒；若對應的錄製已結束就順手清掉
      if (name.endsWith('.crswap')) {
        const base = name.slice(0, -'.crswap'.length);
        if (base !== activeFileName) {
          try {
            await dir.removeEntry(name);
            log.info('cleaned stale crswap', name);
          } catch {
            /* 可能仍被鎖定，下次再清 */
          }
        }
        continue;
      }
      if (name === activeFileName) continue;
      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        if (file.size > 0) {
          out.push({ name, sizeBytes: file.size, lastModified: file.lastModified });
        } else {
          await dir.removeEntry(name); // 空殼檔直接清掉
        }
      } catch (e) {
        log.warn(`skip unreadable file ${name}`, e);
      }
    }
  } catch (e) {
    log.warn('listRecordingFiles failed', e);
  }
  return out.sort((a, b) => b.lastModified - a.lastModified);
}

export async function deleteRecordingFile(name: string): Promise<void> {
  const dir = await getRecordingsDir(false);
  if (!dir) return;
  try {
    await dir.removeEntry(name);
    log.info('deleted', name);
  } catch (e) {
    log.warn(`delete ${name} failed`, e);
  }
  // 連同可能殘留的 .crswap 交換檔一併清掉
  try {
    await dir.removeEntry(`${name}.crswap`);
  } catch {
    /* 不存在即忽略 */
  }
}

export async function getRecordingFile(name: string): Promise<File> {
  const dir = await getRecordingsDir(false);
  if (!dir) throw new AppError('OPFS_OPEN_FAILED', 'recordings dir missing');
  const handle = await dir.getFileHandle(name);
  return handle.getFile();
}

export async function getRecordingFileHandle(name: string): Promise<FileSystemFileHandle> {
  const dir = await getRecordingsDir(false);
  if (!dir) throw new AppError('OPFS_OPEN_FAILED', 'recordings dir missing');
  return dir.getFileHandle(name);
}

/** 開錄前配額檢查；不足 throw OPFS_QUOTA */
export async function assertEnoughQuota(): Promise<void> {
  try {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    const free = quota - usage;
    if (quota > 0 && free < MIN_FREE_BYTES) {
      throw new AppError(
        'OPFS_QUOTA',
        `free ${(free / 1024 / 1024).toFixed(0)}MB < required ${(MIN_FREE_BYTES / 1024 / 1024).toFixed(0)}MB`,
      );
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    log.warn('storage.estimate unavailable, skipping quota check', e);
  }
}

/** 錄製中配額巡檢：剩餘空間是否仍安全（不 throw，回傳布林） */
export async function isQuotaHealthy(): Promise<boolean> {
  try {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    if (quota <= 0) return true;
    return quota - usage > MIN_FREE_BYTES / 2;
  } catch {
    return true;
  }
}
