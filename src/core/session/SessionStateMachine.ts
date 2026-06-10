/**
 * 會話狀態機：唯一的狀態真相（活在 background）。
 * 所有轉移都過 guard，非法轉移直接 throw INVALID_STATE —— 連點、並發、
 * race condition 都在這一層被擋下，core 流程不需要各自防禦。
 */
import { AppError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import type { SessionState } from './types';

const log = createLogger('state');

const TRANSITIONS: Record<SessionState, readonly SessionState[]> = {
  idle: ['countdown', 'recording'],
  countdown: ['recording', 'idle', 'error'],
  recording: ['paused', 'stopping', 'saving', 'error'], // saving = 自動停止（offscreen 已 finalize）
  paused: ['recording', 'stopping', 'saving', 'error'],
  stopping: ['saving', 'error'],
  saving: ['idle', 'error'],
  error: ['idle', 'countdown', 'recording'], // error 後可直接重新開錄（含關閉倒數的情況）
};

export class SessionStateMachine {
  #state: SessionState = 'idle';
  #listeners = new Set<(s: SessionState, prev: SessionState) => void>();

  get state(): SessionState {
    return this.#state;
  }

  can(to: SessionState): boolean {
    return TRANSITIONS[this.#state].includes(to);
  }

  /** 嘗試轉移；非法轉移 throw INVALID_STATE */
  transition(to: SessionState): void {
    if (!this.can(to)) {
      throw new AppError('INVALID_STATE', `illegal transition: ${this.#state} -> ${to}`);
    }
    const prev = this.#state;
    this.#state = to;
    log.info(`${prev} -> ${to}`);
    for (const fn of this.#listeners) {
      try {
        fn(to, prev);
      } catch (e) {
        log.warn('state listener threw', e);
      }
    }
  }

  /** 嘗試轉移；非法時回傳 false 而非 throw（給自動流程用） */
  tryTransition(to: SessionState): boolean {
    if (!this.can(to)) return false;
    this.transition(to);
    return true;
  }

  /** 強制重設（僅 SW 喚醒恢復快照時使用） */
  restore(state: SessionState): void {
    log.warn(`restore state -> ${state}`);
    this.#state = state;
  }

  onChange(fn: (s: SessionState, prev: SessionState) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }
}
