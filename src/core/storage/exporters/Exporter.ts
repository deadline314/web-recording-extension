/**
 * 儲存目的地抽象。新增 Dropbox / S3 / Drive 只需補一個實作。
 */
export interface ExportInput {
  /** offscreen 產生的 blob URL（背景可直接交給 downloads API） */
  blobUrl: string;
  fileName: string;
  sizeBytes: number;
}

export interface ExportResult {
  destination: string;
}

export interface Exporter {
  readonly id: 'local' | 'drive';
  export(input: ExportInput, opts: { askWhereToSave: boolean }): Promise<ExportResult>;
}
