/**
 * 暫存層抽象：錄製 chunk 的落地點。
 * 實作必須做到「即寫即釋放」—— write() 回傳後不得保留 blob 引用。
 */
export interface RecordingArtifact {
  fileName: string;
  sizeBytes: number;
}

export interface StorageSink {
  /** 開啟寫入目標；失敗 throw OPFS_OPEN_FAILED / OPFS_QUOTA */
  open(fileName: string): Promise<void>;

  /**
   * 寫入一個 chunk（非同步排隊，內部保證順序）。
   * 致命錯誤（重試後仍失敗 / 背壓爆表）透過 onFatal 回呼通知，不在此 throw。
   */
  write(blob: Blob): void;

  /** flush 佇列並關檔；回傳成品資訊。錯誤時也盡力 close 保資料。 */
  finalize(): Promise<RecordingArtifact>;

  /** 目前已寫入 bytes（給 UI 即時顯示） */
  readonly bytesWritten: number;
}
