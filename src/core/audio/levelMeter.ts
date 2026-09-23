/**
 * 音量電平取樣（時域 RMS）。
 *
 * 錄製管線、offscreen 的分頁待機預覽、popup 的麥克風測試原本各有一份一模一樣的
 * 「建 analyser → 讀 time domain → 算 RMS → ×2.5 夾到 1」。三份各自漂移的結果是
 * 同一個聲音在不同畫面顯示不同的音量，所以集中在這裡：常數只有一組，演算法只有一份。
 *
 * 刻意不做成 class：呼叫端的生命週期差很多（管線隨 channel、預覽隨 popup），
 * 一個持有 AudioContext 的物件反而多一層要釋放的東西。
 */

/** 小 fft：低 CPU，音量條夠用 */
export const LEVEL_FFT_SIZE = 256;

/**
 * RMS → 顯示值的放大倍率。
 * 人聲與會議音訊的 RMS 通常落在 0.05~0.3，直接畫會幾乎看不到動靜；
 * ×2.5 後在「正常說話」時大約落在音量條的中段。夾在 1 以內，破表不會溢出。
 */
export const LEVEL_SCALE = 2.5;

/** analyser 與它專用的取樣 buffer（buffer 重複使用，不在 interval/rAF 裡重新配置） */
export interface LevelProbe {
  analyser: AnalyserNode;
  buf: Uint8Array<ArrayBuffer>;
}

/** 在既有的 AudioContext 上建一個量音量用的 analyser（呼叫端自己接線） */
export function createLevelProbe(ctx: BaseAudioContext): LevelProbe {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = LEVEL_FFT_SIZE;
  return { analyser, buf: new Uint8Array(analyser.fftSize) };
}

/**
 * 時域取樣 → 0~1 的顯示電平。純函式，好測。
 * buffer 是 Web Audio 的 8-bit 無號時域資料，128 為靜音中線。
 */
export function rmsLevel(buf: ArrayLike<number>): number {
  if (buf.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = ((buf[i] ?? 128) - 128) / 128;
    sum += v * v;
  }
  return Math.min(1, Math.sqrt(sum / buf.length) * LEVEL_SCALE);
}

/**
 * 讀一次電平。
 *
 * @returns 0~1；**null = 讀不到**（沒有 probe，或 analyser 在 context 關閉中拋錯）。
 * 「讀不到」和「真的是 0」必須分得開：音量條把 null 當 0 顯示無妨，但靜音偵測若把
 * 讀取失敗當成靜音，就會在偵測本身壞掉時誤停錄影。
 */
export function readLevel(probe: LevelProbe | null | undefined): number | null {
  if (!probe) return null;
  try {
    probe.analyser.getByteTimeDomainData(probe.buf);
    return rmsLevel(probe.buf);
  } catch {
    return null;
  }
}
