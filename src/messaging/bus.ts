/**
 * 型別安全的訊息匯流排。
 * - 每次 send 帶 timeout，永不永久 pending
 * - handler 一律 try/catch，錯誤序列化回傳（不會讓 sender 收不到回應）
 * - 廣播失敗（對象不存在）一律 swallow
 */
import { AppError, serializeError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import type { Envelope, RequestMapOf, Target, WireResponse } from './protocol';

const log = createLogger('bus');

const DEFAULT_TIMEOUT_MS = 10_000;

function isEnvelope(msg: unknown): msg is Envelope {
  return typeof msg === 'object' && msg !== null && (msg as Envelope).__wre === true;
}

type HandlerMap<T extends Target> = {
  [K in keyof RequestMapOf<T>]: (
    payload: RequestMapOf<T>[K] extends { payload: infer P } ? P : never,
    sender: chrome.runtime.MessageSender,
  ) =>
    | Promise<RequestMapOf<T>[K] extends { response: infer R } ? R : never>
    | (RequestMapOf<T>[K] extends { response: infer R } ? R : never);
};

/** 註冊本 context 的訊息處理器（一個 context 呼叫一次） */
export function handleMessages<T extends Target>(target: T, handlers: Partial<HandlerMap<T>>): void {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!isEnvelope(msg) || msg.target !== target) return undefined;
    const handler = (handlers as Record<string, (p: unknown, s: chrome.runtime.MessageSender) => unknown>)[
      msg.type
    ];
    // 單次回應保護：sender 已消失（popup 關閉）時 sendResponse 會 throw；
    // 序列化 handler 結果本身也可能 throw（DataCloneError）——兩者都不能讓
    // 這條 listener 冒出未捕捉例外，否則整個 context 的訊息通道跟著壞掉。
    let replied = false;
    const reply = (res: WireResponse): void => {
      if (replied) return;
      replied = true;
      try {
        sendResponse(res);
      } catch (e) {
        log.debug(`sendResponse(${msg.type}) failed — receiver gone`, e);
      }
    };
    if (!handler) {
      reply({ ok: false, error: { code: 'NO_HANDLER', message: msg.type } });
      return undefined;
    }
    Promise.resolve()
      .then(() => handler(msg.payload, sender))
      .then((data) => reply({ ok: true, data }))
      .catch((e) => {
        log.warn(`handler ${msg.type} failed:`, e);
        reply({ ok: false, error: serializeError(e) });
      });
    return true; // async sendResponse
  });
}

/** 送出請求並等待回應；timeout / 無回應 / handler 錯誤都轉成 AppError */
export async function send<
  T extends Target,
  K extends keyof RequestMapOf<T> & string,
>(
  target: T,
  type: K,
  payload: RequestMapOf<T>[K] extends { payload: infer P } ? P : never,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<RequestMapOf<T>[K] extends { response: infer R } ? R : never> {
  const envelope: Envelope = { __wre: true, target, type, payload };

  // timer 必須在 race 結束後清掉：部分呼叫的 timeout 長達 10 分鐘
  //（orphan/export），不清會讓 callback 與 closure 一路存活到逾時為止。
  let timer: ReturnType<typeof setTimeout> | undefined;
  let raced: unknown;
  try {
    raced = await Promise.race([
      chrome.runtime.sendMessage(envelope).catch((e: unknown) => {
        throw new AppError('NO_RESPONSE', `${type}: ${e instanceof Error ? e.message : String(e)}`);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new AppError('TIMEOUT', `${type} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const res = raced as WireResponse | undefined;
  if (!res) throw new AppError('NO_RESPONSE', `${type}: empty response`);
  if (!res.ok) throw new AppError(res.error?.code ?? 'UNKNOWN', res.error?.message ?? type);
  return res.data as RequestMapOf<T>[K] extends { response: infer R } ? R : never;
}

/** fire-and-forget 廣播（例如 background → popup）；對象不存在時靜默忽略 */
export function broadcast<
  T extends Target,
  K extends keyof RequestMapOf<T> & string,
>(target: T, type: K, payload: RequestMapOf<T>[K] extends { payload: infer P } ? P : never): void {
  const envelope: Envelope = { __wre: true, target, type, payload };
  void chrome.runtime.sendMessage(envelope).catch(() => {
    /* popup 已關閉等情況：靜默 */
  });
}
