/**
 * 檔案級 Drive 補上傳佇列（與 ingestQueue 對稱的第三道防線）。
 *
 * 現況：ingest「回呼」失敗有 ingestQueue 重試，但 Drive「檔案上傳」本身
 * 失敗（token 過期、斷網）只留本機檔——使用者必須手動重傳，正是
 * 「錄完才發現沒連上」的功虧一簣場景。
 *
 * 本佇列補齊：上傳失敗 → 持久化中繼資料到 chrome.storage.local，
 * **OPFS 暫存檔保留**（成功上傳後才清理）。之後在 SW 啟動、periodic
 * alarm、popup 開啟（interactive=true 可跳授權）、重新連線成功後重試。
 * 上傳成功 → 照常走 ingest 回呼（進既有 ingestQueue 邏輯）→ 清 OPFS。
 *
 * 容錯設計（完全模仿 ingestQueue）：bounded storage、所有 storage 操作
 * try/catch、以 fileName 去重（冪等）、never throws into the caller。
 */
import { createLogger } from '@/shared/logger';
import { DriveAuth } from '@/core/auth/DriveAuth';
import { DriveClient } from '@/core/storage/drive/DriveClient';
import { deleteRecordingFile, getRecordingFile } from '@/core/storage/opfsUtil';
import { enqueueIngest } from './ingestQueue';
import { notifyIngest } from './aiDesktop';

const log = createLogger('uploadQueue');
const KEY = 'drive-upload-pending';
const MAX_ATTEMPTS = 60; // 以 10 分鐘 alarm 節奏約可撐數天
const MAX_QUEUE = 50; // bound storage；超過丟最舊的（OPFS 檔會轉為孤兒可手動救援）

export interface PendingUpload {
  fileName: string;
  mimeType: string;
  /** 上傳目的資料夾；null = 補上傳時依 subfolder/project 走 ensureFolderPath 路徑模式 */
  folderId: string | null;
  subfolder: string;
  project: string;
  /** AI Desktop 模式：上傳成功後要補發 ingest 回呼 */
  aiActive: boolean;
  aiBaseUrl: string;
  aiFolderId: string;
  recordingStartedAt: string;
  recordingEndedAt: string;
  /** 一併補上傳 .meta.json sidecar */
  writeSidecar: boolean;
  sidecarJson: string;
  attempts: number;
  queuedAt: number;
}

async function read(): Promise<PendingUpload[]> {
  try {
    const r = await chrome.storage.local.get(KEY);
    return Array.isArray(r[KEY]) ? (r[KEY] as PendingUpload[]) : [];
  } catch {
    return [];
  }
}

async function write(items: PendingUpload[]): Promise<void> {
  try {
    await chrome.storage.local.set({ [KEY]: items.slice(-MAX_QUEUE) });
  } catch (e) {
    log.warn('persist failed', e);
  }
}

export async function pendingUploadCount(): Promise<number> {
  return (await read()).length;
}

/** 佇列中的檔名清單：這些 OPFS 檔「不是孤兒」，孤兒掃描應排除避免誤刪 */
export async function pendingUploadFileNames(): Promise<string[]> {
  return (await read()).map((i) => i.fileName);
}

/** 持久化一筆失敗的上傳（以 fileName 去重；never throws） */
export async function enqueueUpload(item: Omit<PendingUpload, 'attempts' | 'queuedAt'>): Promise<void> {
  try {
    const items = await read();
    if (items.some((i) => i.fileName === item.fileName)) return;
    items.push({ ...item, attempts: 0, queuedAt: Date.now() });
    await write(items);
    log.info('queued pending upload for retry:', item.fileName);
  } catch (e) {
    log.warn('enqueueUpload failed', e);
  }
}

/**
 * 逐筆重試補上傳。成功 → 補發 ingest 回呼（失敗轉入 ingestQueue）→ 刪
 * OPFS 暫存 → 出列；失敗 → attempts+1 留在佇列（達 MAX_ATTEMPTS 放棄，
 * OPFS 檔轉為孤兒可手動救援）；OPFS 檔已不存在 → 直接丟棄該筆。
 * Never throws；回傳剩餘筆數。``interactive`` 允許跳 OAuth 授權——只在
 * 使用者手勢（開 popup、按重新連線）時傳 true。
 */
export async function drainUploadQueue(interactive = false): Promise<number> {
  const items = await read();
  if (items.length === 0) return 0;

  // 先確認拿得到 token（interactive 時可跳授權）；拿不到就整批下次再試
  let token: string | null = null;
  try {
    token = await new DriveAuth().getToken(interactive);
  } catch {
    token = null;
  }
  if (!token) {
    log.info('drain skipped — no Drive token yet,', items.length, 'uploads pending');
    return items.length;
  }

  const keep: PendingUpload[] = [];
  for (const it of items) {
    // OPFS 檔案已不存在（使用者手動清理／配額回收）→ 無從重傳，丟棄
    let file: File;
    try {
      file = await getRecordingFile(it.fileName);
    } catch {
      log.warn('pending upload dropped — OPFS file missing:', it.fileName);
      continue;
    }

    try {
      const drive = new DriveClient();
      const folderId =
        it.folderId ?? (await drive.ensureFolderPath([it.subfolder, it.project]));
      const uploaded = await drive.uploadResumable({
        file,
        name: it.fileName,
        parentId: folderId,
        mimeType: it.mimeType || 'video/webm',
      });
      // sidecar 屬加值：失敗不影響主檔補上傳結果
      if (it.writeSidecar && it.sidecarJson) {
        const sidecarBase = it.fileName.replace(/\.[^.]+$/, '');
        await drive
          .uploadSmallJson(`${sidecarBase}.meta.json`, it.sidecarJson, folderId)
          .catch((e) => log.warn('sidecar re-upload failed (file is safe)', e));
      }
      // AI Desktop 回呼：照常補發；失敗轉入既有 ingestQueue 重試（冪等）
      if (it.aiActive && it.aiBaseUrl && it.aiFolderId) {
        const ingestParams = {
          fileId: uploaded.id,
          fileName: it.fileName,
          folderId: it.aiFolderId,
          mimeType: it.mimeType || 'video/webm',
          recordingStartedAt: it.recordingStartedAt,
          recordingEndedAt: it.recordingEndedAt,
        };
        try {
          const outcome = await notifyIngest(it.aiBaseUrl, token, ingestParams);
          if (!outcome) await enqueueIngest({ baseUrl: it.aiBaseUrl, ...ingestParams });
        } catch {
          await enqueueIngest({ baseUrl: it.aiBaseUrl, ...ingestParams }).catch(() => {});
        }
      }
      // 上傳成功才清 OPFS 暫存（失敗即忽略，孤兒掃描會再清）
      await deleteRecordingFile(it.fileName).catch(() => {});
      log.info('drained pending upload:', it.fileName);
      continue;
    } catch (e) {
      log.warn('pending upload retry failed:', it.fileName, e);
    }
    const attempts = it.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      // 放棄重試但**不刪檔**：OPFS 檔轉為孤兒，使用者仍可手動救援
      log.warn('giving up on pending upload after', attempts, 'attempts:', it.fileName);
      continue;
    }
    keep.push({ ...it, attempts });
  }
  await write(keep);
  return keep.length;
}
