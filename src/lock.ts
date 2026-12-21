/**
 * Single-instance guard. Two copies of a bot on the same account will cancel
 * each other's orders and double-size entries, and the failure looks like a
 * strategy bug rather than an ops mistake. Cheap insurance.
 *
 * The lock is always anchored to the repo root (absolute path), so starting
 * from another cwd still contends for the same lock. A stale PID is replaced
 * only after confirming the process no longer exists.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { lockFilePath } from './paths.js';

export interface LockOptions {
  lockPath?: string;
  pid?: number;
  /** Injectable liveness check for tests; defaults to signal 0. */
  alive?: (pid: number) => boolean;
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 performs permission/existence checks without delivering a signal.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function lockFixMessage(reason: string, path: string): string {
  return (
    `Lock file ${path} is ${reason}. Refusing to start so a second instance cannot trade. ` +
    `Confirm no bot instance is running, then remove the stale lock with: rm -f "${path}" and restart.`
  );
}

function parseLockPid(raw: string, path: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      lockFixMessage('empty or malformed (expected a single numeric PID)', path),
    );
  }
  const pid = Number(trimmed);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(
      lockFixMessage('an invalid PID (expected a positive integer)', path),
    );
  }
  return pid;
}

export function acquireLock(options: LockOptions = {}): string {
  const lockPath = options.lockPath ?? lockFilePath();
  const pid = options.pid ?? process.pid;
  const alive = options.alive ?? processAlive;
  mkdirSync(dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o644);
      try {
        writeSync(fd, String(pid));
      } finally {
        closeSync(fd);
      }
      return lockPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }

    if (!existsSync(lockPath)) continue;
    const holder = parseLockPid(readFileSync(lockPath, 'utf8'), lockPath);
    if (alive(holder)) {
      throw new Error(
        `Another instance is already running (pid ${holder}, lock ${lockPath}). ` +
          'Stop it first, or remove the lock file only if you are sure it is stale.',
      );
    }
    // Stale lock from a crashed run. Remove it and retry creating exclusively.
    try {
      unlinkSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  throw new Error(`Could not acquire lock ${lockPath} after clearing a stale lock`);
}

export function releaseLock(options: LockOptions = {}): void {
  const lockPath = options.lockPath ?? lockFilePath();
  const pid = options.pid ?? process.pid;
  try {
    if (!existsSync(lockPath)) return;
    const holder = Number(readFileSync(lockPath, 'utf8').trim());
    // Only remove our own lock — never clear a live sibling's.
    if (holder === pid) unlinkSync(lockPath);
  } catch {
    // Best effort on shutdown.
  }
}
