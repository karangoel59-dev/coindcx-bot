/**
 * Repo-rooted runtime paths.
 *
 * `.bot.lock`, `.bot-state` and `logs` belong to the checkout, not to whatever
 * directory a process happened to be started from. Anchoring them to this
 * module's repo root stops a launch from another cwd (systemd vs shell, or a
 * second copy) from silently creating a second lock/state/log directory.
 */

import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface BotPaths {
  root: string;
  lockFile: string;
  stateDir: string;
  logsDir: string;
}

/** Resolve the bot root. Explicit COINDCX_BOT_ROOT must be absolute. */
export function repoRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['COINDCX_BOT_ROOT']?.trim();
  if (!override) return MODULE_REPO_ROOT;
  if (!isAbsolute(override)) {
    throw new Error('COINDCX_BOT_ROOT must be an absolute path so it does not depend on cwd');
  }
  return resolve(override);
}

export function lockFilePath(root: string = repoRoot()): string {
  return join(resolve(root), '.bot.lock');
}

export function stateDirectory(root: string = repoRoot()): string {
  return join(resolve(root), '.bot-state');
}

export function logsDirectory(root: string = repoRoot()): string {
  return join(resolve(root), 'logs');
}

export function botPaths(root: string = repoRoot()): BotPaths {
  const resolved = resolve(root);
  return {
    root: resolved,
    lockFile: lockFilePath(resolved),
    stateDir: stateDirectory(resolved),
    logsDir: logsDirectory(resolved),
  };
}
