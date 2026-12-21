import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileEntryBlockStore, entryBlockStore } from '../src/entry-block.js';
import { loadConfig } from '../src/config.js';
import { acquireLock, releaseLock } from '../src/lock.js';
import { botPaths, logsDirectory, lockFilePath, repoRoot, stateDirectory } from '../src/paths.js';

const repoRootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('runtime paths are absolute and anchored to the repo root, not process cwd', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coindcx-paths-'));
  try {
    const env = { ...process.env };
    delete env['COINDCX_BOT_ROOT'];
    const pathsModule = new URL('../src/paths.ts', import.meta.url).href;
    const script = `import { botPaths } from ${JSON.stringify(pathsModule)}; console.log(JSON.stringify(botPaths()));`;
    const result = spawnSync(process.execPath, ['-e', script], { cwd: directory, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n');
    const parsed = JSON.parse(lines.at(-1)!);
    assert.equal(parsed.root, repoRootDir);
    assert.equal(parsed.lockFile, join(repoRootDir, '.bot.lock'));
    assert.equal(parsed.stateDir, join(repoRootDir, '.bot-state'));
    assert.equal(parsed.logsDir, join(repoRootDir, 'logs'));
    assert.ok(isAbsolute(parsed.lockFile) && isAbsolute(parsed.stateDir) && isAbsolute(parsed.logsDir));
    assert.notEqual(parsed.root, directory);

    const overrideEnv = { ...process.env, COINDCX_BOT_ROOT: directory };
    const override = spawnSync(process.execPath, ['-e', script], { cwd: tmpdir(), env: overrideEnv, encoding: 'utf8' });
    assert.equal(override.status, 0, override.stderr);
    const overridden = JSON.parse(override.stdout.trim().split('\n').at(-1)!);
    assert.equal(overridden.root, directory);
    assert.equal(overridden.lockFile, join(directory, '.bot.lock'));
    assert.equal(overridden.stateDir, join(directory, '.bot-state'));
    assert.equal(overridden.logsDir, join(directory, 'logs'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('explicit relative root override is rejected instead of depending on cwd', () => {
  assert.throws(() => repoRoot({ COINDCX_BOT_ROOT: 'relative/root' }), /must be an absolute path/);
  assert.equal(repoRoot({ COINDCX_BOT_ROOT: '/tmp/synthetic-root' }), '/tmp/synthetic-root');
  assert.deepEqual(botPaths('/tmp/synthetic-root'), {
    root: '/tmp/synthetic-root',
    lockFile: '/tmp/synthetic-root/.bot.lock',
    stateDir: '/tmp/synthetic-root/.bot-state',
    logsDir: '/tmp/synthetic-root/logs',
  });
});

test('logger writes under repo-rooted logs dir even when started from another cwd', () => {
  const root = mkdtempSync(join(tmpdir(), 'coindcx-root-'));
  const launchCwd = mkdtempSync(join(tmpdir(), 'coindcx-cwd-'));
  try {
    const loggerModule = new URL('../src/logger.ts', import.meta.url).href;
    const script = `import { currentLogPath, log } from ${JSON.stringify(loggerModule)}; console.log('PATH=' + currentLogPath()); log.info('synthetic startup probe', { marker: 7 });`;
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: launchCwd,
      env: { ...process.env, COINDCX_BOT_ROOT: root },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const expectedLogs = join(root, 'logs');
    assert.equal(existsSync(expectedLogs), true);
    assert.equal(existsSync(join(launchCwd, 'logs')), false);
    const files = readdirSync(expectedLogs).filter(name => name.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    const logPath = join(expectedLogs, files[0]!);
    assert.ok(result.stdout.includes(`PATH=${logPath}`));
    const records = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records.at(-1).msg, 'synthetic startup probe');
    assert.equal(records.at(-1).marker, 7);
    assert.equal(logsDirectory(root), expectedLogs);
    assert.equal(lockFilePath(root), join(root, '.bot.lock'));
    assert.equal(stateDirectory(root), join(root, '.bot-state'));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(launchCwd, { recursive: true, force: true });
  }
});

test('live entry journal uses absolute repo-rooted state dir and accepts temp state path', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coindcx-state-'));
  try {
    const cfg = { ...loadConfig(), mode: 'live' as const, apiKey: 'synthetic-account-key' };
    const store = entryBlockStore(cfg, join(directory, '.bot-state')) as FileEntryBlockStore;
    assert.ok(store instanceof FileEntryBlockStore);
    assert.ok(isAbsolute(store.path));
    assert.ok(store.path.startsWith(join(directory, '.bot-state')));
    assert.ok(!store.path.includes(cfg.apiKey));
    const defaultStore = entryBlockStore(cfg) as FileEntryBlockStore;
    assert.ok(isAbsolute(defaultStore.path));
    assert.ok(defaultStore.path.startsWith(join(repoRootDir, '.bot-state')));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('second instance refuses while live lock exists; stale PID is replaced safely; release only removes own', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coindcx-lock-'));
  try {
    const path = join(directory, '.bot.lock');
    const lockPath = acquireLock({ lockPath: path, pid: 4242, alive: pid => pid === 4242 });
    assert.equal(lockPath, path);
    assert.equal(readFileSync(path, 'utf8'), '4242');
    assert.throws(
      () => acquireLock({ lockPath: path, pid: 4243, alive: pid => pid === 4242 || pid === 4243 }),
      /Another instance is already running \(pid 4242, lock .*\.bot\.lock\)/,
    );
    assert.equal(readFileSync(path, 'utf8'), '4242');
    // A non-owner release must not clear the live holder.
    releaseLock({ lockPath: path, pid: 4243 });
    assert.equal(existsSync(path), true);
    releaseLock({ lockPath: path, pid: 4242 });
    assert.equal(existsSync(path), false);

    // Stale PID: process no longer alive -> replace with current holder.
    writeFileSync(path, '999999');
    acquireLock({ lockPath: path, pid: 4244, alive: pid => pid === 4244 });
    assert.equal(readFileSync(path, 'utf8'), '4244');

    // Malformed lock fails closed with the path and exact fix rather than silently overwriting.
    writeFileSync(path, 'not-a-pid');
    assert.throws(
      () => acquireLock({ lockPath: path, pid: 4245, alive: () => false }),
      (err: Error) => err.message.includes(`Lock file ${path} is empty or malformed`) &&
        err.message.includes('Refusing to start') &&
        err.message.includes(`rm -f "${path}"`),
    );
    assert.equal(readFileSync(path, 'utf8'), 'not-a-pid');

    // Empty lock also fails closed with the same actionable message.
    writeFileSync(path, '');
    assert.throws(
      () => acquireLock({ lockPath: path, pid: 4245, alive: () => false }),
      (err: Error) => err.message.includes(`Lock file ${path} is empty or malformed`) &&
        err.message.includes(`rm -f "${path}"`),
    );
    assert.equal(readFileSync(path, 'utf8'), '');

    // Numeric but invalid PID names the file and exact fix too.
    writeFileSync(path, '0');
    assert.throws(
      () => acquireLock({ lockPath: path, pid: 4245, alive: () => false }),
      (err: Error) => err.message.includes(`Lock file ${path} is an invalid PID`) &&
        err.message.includes(`rm -f "${path}"`),
    );
    assert.equal(readFileSync(path, 'utf8'), '0');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('repository default lock path stays repo-rooted', () => {
  assert.equal(lockFilePath(), join(repoRootDir, '.bot.lock'));
  assert.equal(stateDirectory(), join(repoRootDir, '.bot-state'));
  assert.equal(logsDirectory(), join(repoRootDir, 'logs'));
});

test('a second process is refused when another live process holds the lock', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coindcx-lock-proc-'));
  const path = join(directory, '.bot.lock');
  const lockModule = new URL('../src/lock.ts', import.meta.url).href;
  const script = `import { acquireLock } from ${JSON.stringify(lockModule)}; acquireLock({ lockPath: ${JSON.stringify(path)} }); console.log('LOCKED'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise<void>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('child lock holder did not start')), 5_000);
      child.stdout!.on('data', chunk => {
        out += String(chunk);
        if (out.includes('LOCKED')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', code => {
        clearTimeout(timer);
        if (!out.includes('LOCKED')) reject(new Error(`child exited early with ${code}`));
      });
    });
    const holderPid = child.pid!;
    assert.equal(readFileSync(path, 'utf8'), String(holderPid));
    assert.throws(
      () => acquireLock({ lockPath: path }),
      new RegExp(`Another instance is already running \\(pid ${holderPid}, lock`),
    );
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.on('exit', () => resolve());
    });
    rmSync(directory, { recursive: true, force: true });
  }
});
