import { logger } from '../../core/logger/index.js';

/** A session whose reg_ack could not be read asks again until a read works or the session ends. */
export interface AckRetry {
  /** Pauses taken so far. The next one is longer, see {@link retryPauseMs}. */
  pauses: number;
  /** Null while a read of the retry runs. */
  timer: NodeJS.Timeout | null;
}

const READ_LIMIT_MS = 15_000;

/**
 * Runs one read of the database. It fails when no answer came within {@link READ_LIMIT_MS}, so a read
 * that hangs does not hold up the retry. Not `timeoutMS`: with that the driver repeats a read that the
 * database refuses, without a pause, until the time is over.
 */
export async function limitedRead<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new Error(`no answer from the database within ${READ_LIMIT_MS} ms`)), READ_LIMIT_MS);
  try {
    return await read(limit.signal);
  } finally {
    clearTimeout(timer);
  }
}

const FIRST_PAUSE_MS = 1_000;
const MAX_PAUSE_MS = 30_000;
/** Up to this part of a pause is cut at random, so servers that failed together ask apart. */
const PAUSE_SPREAD = 0.2;

/** 1 s, 2 s, 4 s ... at most 30 s, less the spread. */
export function retryPauseMs(pauses: number): number {
  const full = Math.min(FIRST_PAUSE_MS * 2 ** pauses, MAX_PAUSE_MS);
  return Math.round(full * (1 - PAUSE_SPREAD * Math.random()));
}

/**
 * The log of failed reads over all sessions: one WARN when the first session has to wait for its
 * reg_ack, one INFO when the last one waits no more.
 */
export class ReadFailureLog {
  private readonly waiting = new Set<string>();
  private since = 0;
  private acked = 0;

  failed(sessionId: string, linkServerId: string | null, err: unknown): void {
    if (this.waiting.size === 0) {
      this.since = Date.now();
      this.acked = 0;
      logger.warn(
        { err, sessionId, linkServerId },
        'biforesting-link: server or policy read failed; no reg_ack goes out until a read works, servers keep the policy they have',
      );
    }
    this.waiting.add(sessionId);
  }

  /** The session waits no more: it got its reg_ack, or it ended without one. */
  done(sessionId: string, acked: boolean): void {
    if (!this.waiting.delete(sessionId)) return;
    if (acked) this.acked += 1;
    if (this.waiting.size > 0) return;
    const info = { failedForMs: Date.now() - this.since, acked: this.acked };
    if (this.acked > 0) logger.info(info, 'biforesting-link: server and policy reads work again, every waiting server got its reg_ack');
    else logger.info(info, 'biforesting-link: no server waits for a reg_ack any more, no read worked until then');
  }
}
