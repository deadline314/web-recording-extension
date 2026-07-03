/**
 * Durable retry queue for the AI Desktop ingest callback.
 *
 * The recording always lands in Google Drive first; the follow-up callback that
 * asks AI Desktop to transcribe it and create the 「📹 會議錄影」 calendar event
 * can fail transiently — backend briefly down, a network blip, or the Drive
 * token having just expired. Without a retry that callback is lost: the file is
 * safely in Drive but the calendar event never appears (the exact symptom we're
 * fixing).
 *
 * So a failed callback is persisted in chrome.storage.local and re-attempted on
 * service-worker startup and on a periodic alarm until it succeeds (or we give
 * up after MAX_ATTEMPTS). The AI Desktop ingest endpoint is idempotent (it
 * de-dupes by Drive file id), so a retry that actually reached the server the
 * first time is harmless — no duplicate event, no re-transcription.
 *
 * Container-light + fault-tolerant: bounded storage, every storage op guarded,
 * never throws into the caller.
 */
import { createLogger } from '@/shared/logger';
import { DriveAuth } from '@/core/auth/DriveAuth';
import { notifyIngest } from './aiDesktop';

const log = createLogger('ingestQueue');
const KEY = 'ai-ingest-pending';
const MAX_ATTEMPTS = 60; // give up after ~ a few days at the periodic cadence
const MAX_QUEUE = 50; // bound storage; oldest entries dropped beyond this

export interface PendingIngest {
  baseUrl: string;
  fileId: string;
  fileName: string;
  folderId: string;
  mimeType: string;
  recordingStartedAt: string;
  recordingEndedAt: string;
  attempts: number;
  queuedAt: number;
}

async function read(): Promise<PendingIngest[]> {
  try {
    const r = await chrome.storage.local.get(KEY);
    return Array.isArray(r[KEY]) ? (r[KEY] as PendingIngest[]) : [];
  } catch {
    return [];
  }
}

async function write(items: PendingIngest[]): Promise<void> {
  try {
    await chrome.storage.local.set({ [KEY]: items.slice(-MAX_QUEUE) });
  } catch (e) {
    log.warn('persist failed', e);
  }
}

export async function pendingIngestCount(): Promise<number> {
  return (await read()).length;
}

/** Persist a failed callback for later retry (de-duped by fileId). */
export async function enqueueIngest(item: Omit<PendingIngest, 'attempts' | 'queuedAt'>): Promise<void> {
  const items = await read();
  if (items.some((i) => i.fileId === item.fileId)) return;
  items.push({ ...item, attempts: 0, queuedAt: Date.now() });
  await write(items);
  log.info('queued pending ingest for retry:', item.fileName);
}

/**
 * Re-attempt every pending callback once. Successes drop off; failures stay and
 * bump their attempt count (until MAX_ATTEMPTS). Never throws; returns the count
 * still pending afterwards. ``interactive`` permits an OAuth prompt — only pass
 * true from a user gesture (e.g. opening the popup).
 */
export async function drainIngestQueue(interactive = false): Promise<number> {
  const items = await read();
  if (items.length === 0) return 0;

  let token: string | null = null;
  try {
    token = await new DriveAuth().getToken(interactive);
  } catch {
    token = null;
  }
  if (!token) {
    log.info('drain skipped — no Drive token yet,', items.length, 'pending');
    return items.length; // retry later once Drive is re-authorised
  }

  const keep: PendingIngest[] = [];
  for (const it of items) {
    let ok = false;
    try {
      const outcome = await notifyIngest(it.baseUrl, token, {
        fileId: it.fileId,
        fileName: it.fileName,
        folderId: it.folderId,
        mimeType: it.mimeType,
        recordingStartedAt: it.recordingStartedAt,
        recordingEndedAt: it.recordingEndedAt,
      });
      ok = !!outcome;
    } catch {
      ok = false;
    }
    if (ok) {
      log.info('drained pending ingest:', it.fileName);
      continue;
    }
    const attempts = it.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      log.warn('giving up on pending ingest after', attempts, 'attempts:', it.fileName);
      continue;
    }
    keep.push({ ...it, attempts });
  }
  await write(keep);
  return keep.length;
}
