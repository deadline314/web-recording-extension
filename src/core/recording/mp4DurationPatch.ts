/**
 * fragmented MP4 時長修補。
 *
 * 背景：MediaRecorder 的 MP4 是串流式分段格式（fMP4），moov 內的
 * mvhd/tkhd/mdhd duration 都是 0（錄製時長未知）。部分播放器
 * （如 Windows 內建播放器）依賴這些欄位顯示與拖曳時間軸。
 *
 * 做法：錄製結束後把已知的總時長就地回寫（固定長度欄位的位元組修補，
 * 不搬移任何資料、不重新封裝），成本近乎為零。
 * 容錯：任何解析失敗都靜默放棄（回傳 false），絕不影響存檔。
 */
import { createLogger } from '@/shared/logger';

const log = createLogger('mp4patch');

interface Box {
  type: string;
  start: number;
  payload: number;
  end: number;
}

interface Patch {
  position: number;
  bytes: Uint8Array<ArrayBuffer>;
}

function readBoxes(v: DataView, start: number, end: number): Box[] {
  const out: Box[] = [];
  let off = start;
  while (off + 8 <= end) {
    let size = v.getUint32(off);
    const type = String.fromCharCode(
      v.getUint8(off + 4),
      v.getUint8(off + 5),
      v.getUint8(off + 6),
      v.getUint8(off + 7),
    );
    let header = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = v.getUint32(off + 8) * 2 ** 32 + v.getUint32(off + 12);
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header) break;
    out.push({ type, start: off, payload: off + header, end: Math.min(off + size, end) });
    off += size;
  }
  return out;
}

const u32 = (value: number): Uint8Array<ArrayBuffer> => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, Math.min(value, 0xffffffff));
  return b;
};

const u64 = (value: number): Uint8Array<ArrayBuffer> => {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, Math.floor(value / 2 ** 32));
  dv.setUint32(4, value >>> 0);
  return b;
};

/** mvhd / mdhd（fullbox，自帶 timescale）的 duration 修補；僅在原值為 0 時動作 */
function headerDurationPatch(v: DataView, payload: number, durationMs: number): { patch: Patch | null; timescale: number } {
  const version = v.getUint8(payload);
  const p = payload + 4; // version(1)+flags(3)
  const timescale = version === 1 ? v.getUint32(p + 16) : v.getUint32(p + 8);
  const durPos = version === 1 ? p + 20 : p + 12;
  const is64 = version === 1;
  const existing = is64 ? v.getUint32(durPos) * 2 ** 32 + v.getUint32(durPos + 4) : v.getUint32(durPos);
  if (existing !== 0 || !timescale) return { patch: null, timescale };
  const scaled = Math.max(1, Math.round((durationMs / 1000) * timescale));
  return { patch: { position: durPos, bytes: is64 ? u64(scaled) : u32(scaled) }, timescale };
}

/** tkhd 的 duration 修補（使用 movie timescale） */
function tkhdDurationPatch(v: DataView, payload: number, durationMs: number, movieTimescale: number): Patch | null {
  if (!movieTimescale) return null;
  const version = v.getUint8(payload);
  const p = payload + 4;
  // v0: ctime4 mtime4 trackId4 reserved4 duration4；v1: ctime8 mtime8 trackId4 reserved4 duration8
  const durPos = version === 1 ? p + 24 : p + 16;
  const is64 = version === 1;
  const existing = is64 ? v.getUint32(durPos) * 2 ** 32 + v.getUint32(durPos + 4) : v.getUint32(durPos);
  if (existing !== 0) return null;
  const scaled = Math.max(1, Math.round((durationMs / 1000) * movieTimescale));
  return { position: durPos, bytes: is64 ? u64(scaled) : u32(scaled) };
}

/**
 * 修補 OPFS 內 fMP4 檔案的 moov 時長欄位。
 * @returns 是否有實際寫入修補
 */
export async function patchMp4Duration(handle: FileSystemFileHandle, durationMs: number): Promise<boolean> {
  try {
    const file = await handle.getFile();
    if (file.size < 64 || durationMs <= 0) return false;
    // moov 在 fMP4 檔頭附近；掃前 4MB 足夠
    const headSize = Math.min(file.size, 4 * 1024 * 1024);
    const v = new DataView(await file.slice(0, headSize).arrayBuffer());

    const moov = readBoxes(v, 0, headSize).find((b) => b.type === 'moov');
    if (!moov || moov.end > headSize) return false;

    const patches: Patch[] = [];
    let movieTimescale = 0;

    const children = readBoxes(v, moov.payload, moov.end);
    const mvhd = children.find((b) => b.type === 'mvhd');
    if (mvhd) {
      const r = headerDurationPatch(v, mvhd.payload, durationMs);
      movieTimescale = r.timescale;
      if (r.patch) patches.push(r.patch);
    }
    for (const trak of children.filter((b) => b.type === 'trak')) {
      const trakChildren = readBoxes(v, trak.payload, trak.end);
      const tkhd = trakChildren.find((b) => b.type === 'tkhd');
      if (tkhd) {
        const p = tkhdDurationPatch(v, tkhd.payload, durationMs, movieTimescale);
        if (p) patches.push(p);
      }
      const mdia = trakChildren.find((b) => b.type === 'mdia');
      if (mdia) {
        const mdhd = readBoxes(v, mdia.payload, mdia.end).find((b) => b.type === 'mdhd');
        if (mdhd) {
          const r = headerDurationPatch(v, mdhd.payload, durationMs);
          if (r.patch) patches.push(r.patch);
        }
      }
    }

    if (patches.length === 0) return false;

    const writable = await handle.createWritable({ keepExistingData: true });
    try {
      for (const patch of patches) {
        await writable.write({ type: 'write', position: patch.position, data: patch.bytes });
      }
    } finally {
      await writable.close();
    }
    log.info(`patched ${patches.length} duration fields (${durationMs}ms)`);
    return true;
  } catch (e) {
    log.warn('mp4 duration patch skipped', e);
    return false;
  }
}
