import type { Hex } from '../report/types.ts';
import { postToDiscord } from './discord.ts';
import type { Logger, LogLevel } from './logger.ts';

const REPEAT_AFTER_MS = 60 * 60 * 1_000;

export interface Alert {
  level: LogLevel;
  /** Warnings and critical alerts of one kind and pool are repeated once an hour at most. */
  kind: string;
  message: string;
  pool?: Hex;
}

/** Logs alerts and posts them to Discord. Never throws and never makes the caller wait. */
export class Alerts {
  readonly #log: Logger;
  readonly #webhookUrl: string | null;
  readonly #lastSent = new Map<string, number>();
  readonly #posting = new Set<Promise<void>>();

  constructor(log: Logger, webhookUrl: string | null) {
    this.#log = log;
    this.#webhookUrl = webhookUrl;
  }

  send({ level, kind, message, pool }: Alert): void {
    if (level !== 'info' && this.#isRepeat(`${kind}:${pool ?? ''}`)) return;
    this.#log(level, 'alert', { kind, pool, message });
    if (this.#webhookUrl === null) return;
    const text = `**${level}** ${kind}${pool ? ` · pool ${pool}` : ''}\n${message}`;
    const posting = postToDiscord(this.#webhookUrl, text)
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : 'unknown error';
        this.#log('warning', 'alert-not-delivered', { kind, pool, reason });
      })
      .finally(() => this.#posting.delete(posting));
    this.#posting.add(posting);
  }

  /** Waits for the messages on their way, before the process ends. */
  async flush(): Promise<void> {
    await Promise.all(this.#posting);
  }

  #isRepeat(key: string): boolean {
    const now = Date.now();
    const last = this.#lastSent.get(key);
    if (last !== undefined && now - last < REPEAT_AFTER_MS) return true;
    this.#lastSent.set(key, now);
    return false;
  }
}
