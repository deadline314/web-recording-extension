/**
 * 分級 logger。production 預設只輸出 warn 以上，
 * 開發時 (import.meta.env.DEV) 全開。零依賴、零成本抽象。
 */

type Level = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

let minLevel: Level = import.meta.env.DEV ? 'debug' : 'warn';

export function setLogLevel(level: Level): void {
  minLevel = level;
}

export interface Logger {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export function createLogger(scope: string): Logger {
  const emit =
    (level: Level, fn: (...a: unknown[]) => void) =>
    (...args: unknown[]) => {
      if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return;
      fn(`[${scope}]`, ...args);
    };
  return {
    debug: emit('debug', console.debug),
    info: emit('info', console.info),
    warn: emit('warn', console.warn),
    error: emit('error', console.error),
  };
}
