/**
 * OPFS 串流寫檔 sink —— 記憶體平坦的核心。
 *
 * 容錯設計：
 * - 寫入佇列：保證順序，單 chunk 失敗重試 1 次
 * - 背壓上限：佇列深度 > MAX_PENDING 視為磁碟異常 → onFatal（避免 chunk 堆積爆記憶體）
 * - durability checkpoint：每 CHECKPOINT_BYTES close+reopen，
 *   瀏覽器崩潰最多只丟最後一段（createWritable 的資料在 close 前不落地）
 * - finalize 絕不 abort：錯誤時也 close 保資料，孤兒檔之後可救援
 */
import { AppError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import type { RecordingArtifact, StorageSink } from './StorageSink';
import { RECORDINGS_DIR } from './opfsUtil';

const log = createLogger('opfs');

const MAX_PENDING = 32;
const CHECKPOINT_BYTES = 32 * 1024 * 1024; // 32MB

export class OpfsSink implements StorageSink {
  #fileHandle: FileSystemFileHandle | null = null;
  #writable: FileSystemWritableFileStream | null = null;
  #queue: Promise<void> = Promise.resolve();
  #pending = 0;
  #bytes = 0;
  #bytesSinceCheckpoint = 0;
  #failed = false;
  #finalized = false;
  #fileName = '';
  readonly #onFatal: (error: AppError) => void;

  constructor(onFatal: (error: AppError) => void) {
    this.#onFatal = onFatal;
  }

  get bytesWritten(): number {
    return this.#bytes;
  }

  async open(fileName: string): Promise<void> {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(RECORDINGS_DIR, { create: true });
      this.#fileHandle = await dir.getFileHandle(fileName, { create: true });
      this.#writable = await this.#fileHandle.createWritable();
      this.#fileName = fileName;
      log.info('sink opened:', fileName);
    } catch (e) {
      throw new AppError('OPFS_OPEN_FAILED', e instanceof Error ? e.message : String(e));
    }
  }

  write(blob: Blob): void {
    if (this.#failed || this.#finalized) return; // fatal 後丟棄後續 chunk（已走救援路徑）
    if (this.#pending >= MAX_PENDING) {
      this.#fail(new AppError('WRITE_BACKPRESSURE', `queue depth ${this.#pending} >= ${MAX_PENDING}`));
      return;
    }
    this.#pending++;
    const size = blob.size;
    this.#queue = this.#queue
      .then(() => this.#writeWithRetry(blob))
      .then(() => {
        this.#bytes += size;
        this.#bytesSinceCheckpoint += size;
        if (this.#bytesSinceCheckpoint >= CHECKPOINT_BYTES) {
          this.#bytesSinceCheckpoint = 0;
          return this.#checkpoint();
        }
      })
      .catch((e) => {
        this.#fail(
          e instanceof AppError ? e : new AppError('OPFS_WRITE_FAILED', e instanceof Error ? e.message : String(e)),
        );
      })
      .finally(() => {
        this.#pending--;
      });
    // 不保留 blob 引用：閉包僅存活到該 chunk 寫完
  }

  async #writeWithRetry(blob: Blob): Promise<void> {
    if (!this.#writable) throw new AppError('OPFS_WRITE_FAILED', 'sink not open');
    try {
      await this.#writable.write(blob);
    } catch (first) {
      log.warn('chunk write failed, retrying once', first);
      // 重試前先回到最後一個「確定寫好」的位移。第一次可能已經寫進去一部分才拋錯，
      // 直接重寫會把那段位元組寫兩次，產出一個播不動的檔案。#bytes 只在整個 chunk
      // 成功後才累加，所以它就是可信的位移；失敗時 seek 過去等於沒動。
      await this.#writable.seek(this.#bytes);
      await this.#writable.write(blob); // 再失敗交給上層 fatal
    }
  }

  /**
   * durability checkpoint：close 讓資料真正落地，再 reopen 續寫。
   * 瀏覽器崩潰時最多丟 checkpoint 之後的資料。
   */
  async #checkpoint(): Promise<void> {
    if (!this.#fileHandle || !this.#writable) return;
    await this.#writable.close();
    this.#writable = await this.#fileHandle.createWritable({ keepExistingData: true });
    await this.#writable.seek(this.#bytes);
    log.debug(`checkpoint at ${(this.#bytes / 1024 / 1024).toFixed(1)}MB`);
  }

  #fail(error: AppError): void {
    if (this.#failed) return;
    this.#failed = true;
    log.error('sink fatal:', error.code, error.message);
    this.#onFatal(error);
  }

  /** flush + close。即使中途有錯誤也盡力 close 保住已寫入資料。 */
  async finalize(): Promise<RecordingArtifact> {
    if (this.#finalized) return { fileName: this.#fileName, sizeBytes: this.#bytes };
    this.#finalized = true;
    try {
      await this.#queue; // flush 剩餘寫入（個別錯誤已在佇列內 catch）
    } catch {
      /* queue 錯誤已走 onFatal */
    }
    try {
      if (this.#writable) await this.#writable.close();
    } catch (e) {
      log.warn('close on finalize failed', e);
    }
    this.#writable = null;
    log.info(`finalized ${this.#fileName}: ${(this.#bytes / 1024 / 1024).toFixed(1)}MB`);
    return { fileName: this.#fileName, sizeBytes: this.#bytes };
  }
}
