/**
 * Failure classification, exponential action backoff/circuit, and repeated-log
 * suppression.
 *
 * During an expired-key incident the same action failure was logged tens of
 * thousands of times in a day. Two rules prevent that without weakening exit
 * safety: failed actions back off exponentially (capped, then reset on
 * success), and repeated identical failures collapse into one line plus
 * periodic suppression summaries. Classification adds an explicit errorKind
 * so auth problems are clear in the log.
 */

import { log } from './logger.js';

export type ErrorKind = 'auth' | 'rate-limit' | 'network' | 'other';

function errorStatus(err: unknown): number | undefined {
  if (err === null || typeof err !== 'object') return undefined;
  const record = err as Record<string, unknown>;
  const candidates = [record['status'], (record['response'] as Record<string, unknown> | undefined)?.['status']];
  for (const candidate of candidates) {
    const n = Number(candidate);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err !== null && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return String(err);
}

export function classifyError(err: unknown): ErrorKind {
  const status = errorStatus(err);
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate-limit';
  const message = errorMessage(err);
  if (
    /\b(401|403)\b/.test(message) ||
    /unauthori[sz]ed|forbidden|api[\s_-]?key.*(expired|invalid|revoked)|expired.*(api[\s_-]?)?key|invalid.*(api[\s_-]?)?key|authentication failed/i.test(message)
  ) {
    return 'auth';
  }
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|timeout|fetch failed|proxy/i.test(message)) {
    return 'network';
  }
  return 'other';
}

export interface BackoffSnapshot {
  failures: number;
  kind: ErrorKind;
  delayMs: number;
  nextAttemptAt: number;
}

export interface FailureBackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  authBaseDelayMs?: number;
  authMaxDelayMs?: number;
  now?: () => number;
}

/** Capped exponential backoff per action key. A failed attempt opens it. */
export class FailureBackoff {
  private readonly states = new Map<string, BackoffSnapshot>();
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly authBaseDelayMs: number;
  private readonly authMaxDelayMs: number;
  private readonly now: () => number;

  constructor(options: FailureBackoffOptions = {}) {
    this.baseDelayMs = options.baseDelayMs ?? 5_000;
    this.maxDelayMs = options.maxDelayMs ?? 60_000;
    this.authBaseDelayMs = options.authBaseDelayMs ?? 5_000;
    this.authMaxDelayMs = options.authMaxDelayMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  /** True when the action is outside its backoff window. */
  allow(key: string): boolean {
    const state = this.states.get(key);
    return !state || this.now() >= state.nextAttemptAt;
  }

  recordFailure(key: string, err: unknown): BackoffSnapshot {
    const kind = classifyError(err);
    const previous = this.states.get(key);
    const failures = (previous?.failures ?? 0) + 1;
    const auth = kind === 'auth';
    const base = auth ? this.authBaseDelayMs : this.baseDelayMs;
    const max = auth ? this.authMaxDelayMs : this.maxDelayMs;
    // Preserve a single immediate retry for transient one-off failures; the
    // circuit opens (exponential backoff) from the second consecutive failure.
    const delayMs = failures <= 1 ? 0 : Math.min(max, base * 2 ** Math.min(failures - 2, 30));
    const nextAttemptAt = this.now() + delayMs;
    const snapshot: BackoffSnapshot = { failures, kind, delayMs, nextAttemptAt };
    this.states.set(key, snapshot);
    return snapshot;
  }

  /** Clears the backoff for a key after a successful attempt; returns prior state. */
  recordSuccess(key: string): BackoffSnapshot | null {
    const previous = this.states.get(key) ?? null;
    this.states.delete(key);
    return previous;
  }

  snapshot(key: string): BackoffSnapshot | null {
    return this.states.get(key) ?? null;
  }

  reset(): void {
    this.states.clear();
  }
}

export interface RepeatedErrorReporterOptions {
  now?: () => number;
  /** Minimum time between summary lines for the same failure stream. */
  summaryIntervalMs?: number;
}

interface RepeatState {
  firstAt: number;
  lastAt: number;
  lastEmitAt: number;
  total: number;
  suppressedSinceLastLog: number;
}

/**
 * Suppresses repeated identical failures for one stream key. The first line
 * is emitted normally; subsequent failures are counted and only a periodic
 * summary line is written, including how many lines were suppressed.
 */
export class RepeatedErrorReporter {
  private readonly states = new Map<string, RepeatState>();
  private readonly now: () => number;
  private readonly summaryIntervalMs: number;

  constructor(options: RepeatedErrorReporterOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.summaryIntervalMs = options.summaryIntervalMs ?? 300_000;
  }

  report(
    streamKey: string,
    level: 'warn' | 'error',
    msg: string,
    fields: Record<string, unknown>,
  ): void {
    const now = this.now();
    const existing = this.states.get(streamKey);
    if (!existing) {
      this.states.set(streamKey, {
        firstAt: now, lastAt: now, lastEmitAt: now, total: 1, suppressedSinceLastLog: 0,
      });
      log[level](msg, fields);
      return;
    }
    existing.lastAt = now;
    existing.total += 1;
    existing.suppressedSinceLastLog += 1;
    if (now - existing.lastEmitAt < this.summaryIntervalMs) return;

    log[level](msg, {
      ...fields,
      repeatedErrorSummary: true,
      totalOccurrences: existing.total,
      suppressedSinceLastLog: existing.suppressedSinceLastLog,
      firstAt: new Date(existing.firstAt).toISOString(),
      lastAt: new Date(existing.lastAt).toISOString(),
    });
    existing.lastEmitAt = now;
    existing.suppressedSinceLastLog = 0;
  }

  /** Clears failure streams matching a prefix after success; returns count of occurrences. */
  success(prefix: string): number {
    let cleared = 0;
    for (const [key, state] of this.states) {
      if (key.startsWith(prefix)) {
        cleared += state.total;
        this.states.delete(key);
      }
    }
    return cleared;
  }

  reset(): void {
    this.states.clear();
  }
}
