import test from 'node:test';
import assert from 'node:assert/strict';
import { CoinDCXAPIError, CoinDCXClient } from '@nemesis-oss/coindcx-sdk';
import { Broker, type ConfirmationClock } from '../src/broker.js';
import { loadConfig, type Config } from '../src/config.js';
import { Engine } from '../src/engine.js';
import {
  classifyError,
  FailureBackoff,
  RepeatedErrorReporter,
} from '../src/error-policy.js';
import { checkOrder, liveEntryMinNotionalError, quantizeQuantity } from '../src/instrument.js';
import { log } from '../src/logger.js';
import type { PriceFeed } from '../src/marks.js';
import { effectiveConfigRecord, packageVersion, strategyParams } from '../src/startup.js';
import { MemoryEntryBlockStore } from '../src/entry-block.js';

const noop = (): void => {};
const realLog = { info: log.info, warn: log.warn, error: log.error, debug: log.debug };
for (const level of ['info', 'warn', 'error', 'debug'] as const) log[level] = noop;

const baseConfig = (): Config => ({
  ...loadConfig(),
  mode: 'live',
  dryRun: false,
  pair: 'B-SYNTH_USDT',
  apiKey: 'SYNTH_API_KEY_VALUE',
  apiSecret: 'SYNTH_API_SECRET_VALUE',
  strategy: 'trend-vote',
  riskPercent: 0.5,
  stopLossPct: 0.2,
  leverage: 3,
  maxOrderQuantity: 10,
  maxOrderNotional: 1000,
  maxSlippagePct: 0.005,
  stopOverrunTolerance: 0.1,
});

const syntheticInstrument = {
  pair: 'B-SYNTH_USDT',
  status: 'active',
  quantityIncrement: 0.001,
  priceIncrement: 0.01,
  minQuantity: 0.001,
  maxQuantity: 1000,
  minNotional: 6,
  maxMarketOrderQuantity: null,
  maxLeverageLong: 100,
  maxLeverageShort: 100,
  takerFee: null,
  exitOnly: false,
};

function syntheticPrices(mark = 250, bid = 249.99, ask = 250.01): PriceFeed {
  return {
    requireFreshMark: () => mark,
    getMark: () => mark,
    getBidAsk: () => ({ bid, ask }),
    isStale: () => false,
  } as unknown as PriceFeed;
}

function syntheticClock(): ConfirmationClock {
  let now = 10_000;
  return { now: () => now, sleep: async ms => { now += ms; } };
}

function syntheticBroker(request: Parameters<typeof Broker>[3], config = baseConfig()): Broker {
  const client = new CoinDCXClient({ apiKey: config.apiKey, apiSecret: config.apiSecret });
  const b = new Broker(client, config, syntheticPrices(), request, new MemoryEntryBlockStore(), syntheticClock());
  (b as any).instrument = syntheticInstrument;
  return b;
}

const openPosition = (extras: Record<string, unknown> = {}) => ({
  id: 'synthetic-position-1', pair: 'B-SYNTH_USDT', active_pos: 0.01, avg_price: 250,
  stop_loss_trigger: 200, take_profit_trigger: null, ...extras,
});

test('effective startup config record is whitelisted, non-secret and includes process context', () => {
  const cfg = baseConfig();
  cfg.takeProfitPct = 0.4;
  cfg.dashboardPort = 9876;
  const record = effectiveConfigRecord(cfg, {
    pid: 4242,
    cwd: '/synthetic/launch/cwd',
    version: '9.9.9-synthetic',
    logPath: '/synthetic/repo/logs/bot-2026-12-21.jsonl',
    lockPath: '/synthetic/repo/.bot.lock',
  });
  assert.deepEqual(record, {
    pid: 4242,
    cwd: '/synthetic/launch/cwd',
    version: '9.9.9-synthetic',
    logPath: '/synthetic/repo/logs/bot-2026-12-21.jsonl',
    lockPath: '/synthetic/repo/.bot.lock',
    dashboardPort: 9876,
    mode: 'live',
    dryRun: false,
    pair: 'B-SYNTH_USDT',
    strategy: 'trend-vote',
    strategyParams: { lookbacks: [20, 60, 120], entry: 'all', allowShorts: false },
    candleInterval: cfg.candleInterval,
    leverage: 3,
    marginType: 'isolated',
    riskPercent: 0.5,
    stopLossPct: 0.2,
    takeProfitPct: 0.4,
    maxOrderQuantity: 10,
    maxOrderNotional: 1000,
    maxSlippagePct: 0.005,
    stopOverrunTolerance: 0.1,
    warmupCandles: cfg.warmupCandles,
  });
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes('SYNTH_API_KEY_VALUE'), false);
  assert.equal(serialized.includes('SYNTH_API_SECRET_VALUE'), false);
  assert.equal(serialized.includes('apiKey'), false);
  assert.equal(serialized.includes('apiSecret'), false);
  assert.equal(serialized.includes('wsUrl'), false);
  assert.deepEqual(strategyParams({ ...cfg, strategy: 'ema-cross' }), { emaFast: cfg.emaFast, emaSlow: cfg.emaSlow });
  assert.equal(packageVersion(), '0.1.0');
});

test('minNotional order check rejects below boundary and accepts exact boundary with synthetic values', () => {
  const below = checkOrder(syntheticInstrument, 0.023, 250, 3, 'buy');
  assert.equal(below.ok, false);
  assert.match(below.reason ?? '', /notional 5\.75 is below the venue minimum 6/);
  const boundary = checkOrder(syntheticInstrument, 0.024, 250, 3, 'buy');
  assert.equal(boundary.ok, true);
  const above = checkOrder(syntheticInstrument, 0.025, 250, 3, 'buy');
  assert.equal(above.ok, true);
  const quantizedBelow = quantizeQuantity(syntheticInstrument, 0.0239);
  assert.equal(quantizedBelow, 0.023);
  assert.equal(checkOrder(syntheticInstrument, quantizedBelow, 250, 3, 'buy').ok, false);
  const quantizedBoundary = quantizeQuantity(syntheticInstrument, 0.0249);
  assert.equal(quantizedBoundary, 0.024);
  assert.equal(checkOrder(syntheticInstrument, quantizedBoundary, 250, 3, 'buy').ok, true);
});

test('live minNotional gate rejects below boundary with config-key message and skips paper/dry-run', () => {
  const cfg = baseConfig();
  const below = liveEntryMinNotionalError(cfg, syntheticInstrument, 0.02, 250);
  assert.ok(below);
  assert.match(below!, /B-SYNTH_USDT/);
  assert.match(below!, /projected entry notional 5\.00/);
  assert.match(below!, /< minNotional 6/);
  assert.match(below!, /RISK_PERCENT=0\.5/);
  assert.match(below!, /STOP_LOSS_PCT=0\.2/);
  assert.match(below!, /LEVERAGE=3/);
  assert.match(below!, /MAX_ORDER_QUANTITY=10/);
  assert.match(below!, /MAX_ORDER_NOTIONAL=1000/);
  assert.match(below!, /MAX_SLIPPAGE_PCT=0\.005/);
  assert.equal(liveEntryMinNotionalError(cfg, syntheticInstrument, 0.024, 250), null);
  assert.equal(liveEntryMinNotionalError(cfg, syntheticInstrument, 0.025, 250), null);
  assert.equal(liveEntryMinNotionalError({ ...cfg, mode: 'paper' }, syntheticInstrument, 0.02, 250), null);
  assert.equal(liveEntryMinNotionalError({ ...cfg, dryRun: true }, syntheticInstrument, 0.02, 250), null);
  assert.equal(liveEntryMinNotionalError(cfg, { ...syntheticInstrument, minNotional: 0 }, 0.02, 250), null);
  assert.match(liveEntryMinNotionalError(cfg, syntheticInstrument, 0, 250) ?? '', /below venue minNotional/);
});

test('broker live startup sizing gate fails fast only for live non-dry-run sizes below minNotional', async () => {
  let walletReads = 0;
  const request = async (_method: 'GET' | 'POST', path: string) => {
    if (path === 'wallets') {
      walletReads++;
      return [{ currency_short_name: 'USDT', available_balance: '100' }];
    }
    throw new Error(`Unexpected ${path}`);
  };
  const b = syntheticBroker(request);
  await assert.rejects(b.validateLiveEntrySizing(), err => {
    const msg = (err as Error).message;
    assert.match(msg, /B-SYNTH_USDT/);
    assert.match(msg, /RISK_PERCENT=0\.5/);
    assert.match(msg, /STOP_LOSS_PCT=0\.2/);
    assert.match(msg, /MAX_ORDER_QUANTITY=10/);
    assert.match(msg, /< minNotional 6/);
    return true;
  });
  assert.equal(walletReads, 1);

  // Exact boundary passes (synthetic equity 240 -> risk 1.2 / stop distance 50 = 0.024).
  const boundaryBroker = syntheticBroker(async (_m, path) => {
    if (path === 'wallets') return [{ currency_short_name: 'USDT', available_balance: '240' }];
    throw new Error(path);
  });
  await boundaryBroker.validateLiveEntrySizing();

  // Configured cap pushing sizing below minNotional still fails and names the cap.
  const cappedBroker = syntheticBroker(async (_m, path) => {
    if (path === 'wallets') return [{ currency_short_name: 'USDT', available_balance: '240' }];
    throw new Error(path);
  }, { ...baseConfig(), maxOrderQuantity: 0.02 });
  await assert.rejects(cappedBroker.validateLiveEntrySizing(), /MAX_ORDER_QUANTITY=0\.02.*below|below venue minNotional.*MAX_ORDER_QUANTITY=0\.02/s);

  const notionalCappedBroker = syntheticBroker(async (_m, path) => {
    if (path === 'wallets') return [{ currency_short_name: 'USDT', available_balance: '240' }];
    throw new Error(path);
  }, { ...baseConfig(), maxOrderNotional: 5 });
  await assert.rejects(notionalCappedBroker.validateLiveEntrySizing(), /MAX_ORDER_NOTIONAL=5/);

  // Paper and dry-run never invoke live minNotional gate (and do not read wallets here).
  let skippedReads = 0;
  const paperBroker = syntheticBroker(async (_m, path) => {
    skippedReads++;
    throw new Error(`must not read ${path}`);
  }, { ...baseConfig(), mode: 'paper' });
  await paperBroker.validateLiveEntrySizing();
  const dryBroker = syntheticBroker(async (_m, path) => {
    skippedReads++;
    throw new Error(`must not read ${path}`);
  }, { ...baseConfig(), dryRun: true });
  await dryBroker.validateLiveEntrySizing();
  assert.equal(skippedReads, 0);
});

test('target and stop-backstop at the same candle boundary submit exactly one exit order', async () => {
  let flat = false;
  let exitSubmissions = 0;
  const b = syntheticBroker(async (_m, path, body) => {
    if (path === 'positions') return flat ? [] : [openPosition()];
    if (path === 'positions/exit') {
      exitSubmissions++;
      assert.equal(body!.id, 'synthetic-position-1');
      flat = true;
      return {};
    }
    throw new Error(path);
  });
  const prices = syntheticPrices(50, 49.99, 50.01);
  const e = new Engine({} as any, baseConfig(), b, prices, {} as any) as any;
  e.pendingTarget = 'flat';
  e.targetVersion = 1;
  await Promise.all([e.drainTarget(), e.monitorStop()]);
  assert.equal(exitSubmissions, 1);
  assert.equal(b.isExitPending(), false);
});

test('pending exit blocks protection mutations and duplicate exit submissions', async () => {
  let flat = false;
  let exitSubmissions = 0;
  let releaseExit!: () => void;
  const exitGate = new Promise<void>(resolve => { releaseExit = resolve; });
  const b = syntheticBroker(async (_m, path) => {
    if (path === 'positions') return flat ? [] : [openPosition()];
    if (path === 'positions/exit') {
      exitSubmissions++;
      await exitGate;
      flat = true;
      return {};
    }
    if (path === 'positions/create_tpsl') throw new Error('must not mutate protection during exit');
    throw new Error(path);
  });
  const first = b.flatten('signal:flat');
  // Wait until the exit request is in flight.
  while (exitSubmissions === 0) await new Promise(resolve => setImmediate(resolve));
  const pos = await b.getPosition();
  await assert.rejects(b.ensureProtection(pos!, 200, undefined), /Exit confirmation is pending/);
  const second = b.flatten('stop-backstop');
  assert.equal(exitSubmissions, 1);
  releaseExit();
  await Promise.all([first, second]);
  assert.equal(exitSubmissions, 1);
  assert.equal(b.isExitPending(), false);
});

test('target drain confirms a pending exit without submitting another exit', async () => {
  const reasons: string[] = [];
  let exitSubmissions = 0;
  const b = {
    isExitPending: () => true,
    getPosition: async () => openPosition(),
    flatten: async (reason: string) => { reasons.push(reason); },
    open: async () => { throw new Error('must not enter'); },
  } as unknown as Broker;
  const e = new Engine({} as any, baseConfig(), b, syntheticPrices(), {} as any) as any;
  e.pendingTarget = 'flat';
  e.targetVersion = 1;
  await e.drainTarget();
  assert.deepEqual(reasons, ['pending-exit']);
  assert.equal(exitSubmissions, 0);
});

test('classifyError distinguishes auth, rate-limit, network and other failures', () => {
  assert.equal(classifyError(new CoinDCXAPIError('denied', 401, {}, 'GET', 'wallets')), 'auth');
  assert.equal(classifyError(new CoinDCXAPIError('denied', 403, {}, 'GET', 'wallets')), 'auth');
  assert.equal(classifyError(new Error('API key expired')), 'auth');
  assert.equal(classifyError(new Error('unauthorized request')), 'auth');
  assert.equal(classifyError(new CoinDCXAPIError('slow down', 429, {}, 'GET', 'wallets')), 'rate-limit');
  assert.equal(classifyError(new Error('read ECONNRESET')), 'network');
  assert.equal(classifyError(new Error('socket hang up')), 'network');
  assert.equal(classifyError(new Error('unexpected shape')), 'other');
});

test('failure backoff allows one retry then grows exponentially to a cap and resets on success', () => {
  let now = 0;
  const backoff = new FailureBackoff({
    now: () => now,
    baseDelayMs: 1_000,
    maxDelayMs: 5_000,
    authBaseDelayMs: 2_000,
    authMaxDelayMs: 8_000,
  });
  const auth = new CoinDCXAPIError('API key expired', 401, {}, 'GET', 'wallets');
  assert.equal(backoff.allow('target'), true);
  const first = backoff.recordFailure('target', auth);
  assert.equal(first.kind, 'auth');
  assert.equal(first.failures, 1);
  assert.equal(first.delayMs, 0);
  assert.equal(backoff.allow('target'), true);
  const second = backoff.recordFailure('target', auth);
  assert.equal(second.failures, 2);
  assert.equal(second.delayMs, 2_000);
  assert.equal(backoff.allow('target'), false);
  now = 1_999;
  assert.equal(backoff.allow('target'), false);
  now = 2_000;
  assert.equal(backoff.allow('target'), true);
  const third = backoff.recordFailure('target', auth);
  assert.equal(third.delayMs, 4_000);
  now = 6_000;
  assert.equal(backoff.allow('target'), true);
  let snap = backoff.recordFailure('target', auth);
  assert.equal(snap.delayMs, 8_000);
  for (let i = 0; i < 10; i++) snap = backoff.recordFailure('target', auth);
  assert.equal(snap.delayMs, 8_000);
  // Other failure class uses normal cap.
  let normal = backoff.recordFailure('other', new Error('unexpected'));
  for (let i = 0; i < 20; i++) normal = backoff.recordFailure('other', new Error('unexpected'));
  assert.equal(normal.delayMs, 5_000);
  const prior = backoff.recordSuccess('target');
  assert.equal(prior?.failures, snap.failures);
  assert.equal(backoff.allow('target'), true);
  assert.equal(backoff.recordSuccess('target'), null);
});

test('repeated error reporter suppresses duplicates and emits periodic suppression summaries', () => {
  let now = 0;
  const calls: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  log.error = (msg, fields) => { calls.push({ level: 'error', msg, fields: fields ?? {} }); };
  const reporter = new RepeatedErrorReporter({ now: () => now, summaryIntervalMs: 1_000 });
  try {
    for (let i = 0; i < 4; i++) {
      reporter.report('action:stop-backstop:auth', 'error', 'action failed', { who: 'stop-backstop', errorKind: 'auth' });
      now += 100;
    }
    assert.equal(calls.length, 1);
    now = 1_000;
    reporter.report('action:stop-backstop:auth', 'error', 'action failed', { who: 'stop-backstop', errorKind: 'auth' });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.fields['repeatedErrorSummary'], true);
    assert.equal(calls[1]!.fields['totalOccurrences'], 5);
    assert.equal(calls[1]!.fields['suppressedSinceLastLog'], 4);
    assert.equal(calls[1]!.fields['errorKind'], 'auth');
    const cleared = reporter.success('action:stop-backstop:');
    assert.equal(cleared, 5);
    now = 1_100;
    reporter.report('action:stop-backstop:auth', 'error', 'action failed', { who: 'stop-backstop', errorKind: 'auth' });
    assert.equal(calls.length, 3);
    assert.equal(calls[2]!.fields['repeatedErrorSummary'], undefined);
  } finally {
    log.error = realLog.error;
  }
});

test('engine action failures throttle auth floods, recover after key restoration and keep exit safety', async () => {
  let now = 0;
  const errors: { msg: string; fields: Record<string, unknown> }[] = [];
  const infos: { msg: string; fields: Record<string, unknown> }[] = [];
  log.error = (msg, fields) => { errors.push({ msg, fields: fields ?? {} }); };
  log.info = (msg, fields) => { infos.push({ msg, fields: fields ?? {} }); };
  try {
    const backoff = new FailureBackoff({
      now: () => now,
      baseDelayMs: 1_000,
      maxDelayMs: 4_000,
      authBaseDelayMs: 1_000,
      authMaxDelayMs: 4_000,
    });
    const reporter = new RepeatedErrorReporter({ now: () => now, summaryIntervalMs: 5_000 });
    let fail = true;
    let attempts = 0;
    const b = {
      isExitPending: () => false,
      getPosition: async () => openPosition({ stop_loss_trigger: 200 }),
      ensureProtection: async () => {},
      flatten: async () => {},
    } as unknown as Broker;
    const e = new Engine({} as any, baseConfig(), b, syntheticPrices(50, 49.99, 50.01), {} as any, {
      now: () => now,
      backoff,
      errorReporter: reporter,
    }) as any;
    const action = async (): Promise<void> => {
      attempts++;
      if (fail) throw new CoinDCXAPIError('API key expired', 401, {}, 'POST', 'positions/exit');
    };
    await e.withLock('target', action); // t=0 fail #1, logs once
    assert.equal(attempts, 1);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.fields['errorKind'], 'auth');
    now = 100;
    await e.withLock('target', action); // immediate retry allowed, fail #2 opens 1s backoff
    assert.equal(attempts, 2);
    assert.equal(errors.length, 1);
    now = 500;
    await e.withLock('target', action); // inside backoff, skipped
    assert.equal(attempts, 2);
    now = 1_100;
    await e.withLock('target', action); // fail #3, 2s backoff
    assert.equal(attempts, 3);
    now = 3_100;
    await e.withLock('target', action); // fail #4, 4s backoff
    assert.equal(attempts, 4);
    now = 7_100;
    await e.withLock('target', action); // fail #5, summary emitted (>=5s since first)
    assert.equal(attempts, 5);
    assert.equal(errors.length, 2);
    assert.equal(errors[1]!.fields['repeatedErrorSummary'], true);
    assert.equal(errors[1]!.fields['suppressedSinceLastLog'], 4);
    assert.equal(errors[1]!.fields['totalOccurrences'], 5);

    // Key restored: next allowed attempt succeeds, clears backoff and logs recovery.
    fail = false;
    now = 11_100;
    await e.withLock('target', action);
    assert.equal(attempts, 6);
    assert.ok(infos.some(entry => entry.msg === 'action recovered' && entry.fields['who'] === 'target'));
    assert.equal(backoff.allow('target'), true);
    // A new failure after recovery logs immediately again (dedupe state cleared).
    fail = true;
    now = 11_200;
    await e.withLock('target', action);
    assert.equal(attempts, 7);
    assert.equal(errors.length, 3);
    assert.equal(errors[2]!.fields['repeatedErrorSummary'], undefined);

    // Safety path: while backoff is open, monitorStop does not hammer the venue;
    // once the window elapses with auth restored, the stop-backstop exit runs.
    let flattenCalls: string[] = [];
    let protectionAttempts = 0;
    let authDown = true;
    const safetyPosition = {
      id: 'synthetic-position-1', pair: 'B-SYNTH_USDT', side: 'long' as const, size: 0.01,
      entryPrice: 250, markPrice: 50, leverage: 3, unrealizedPnl: null,
      stopLoss: 200, takeProfit: null,
    };
    const safetyBroker = {
      isExitPending: () => false,
      getPosition: async () => safetyPosition,
      ensureProtection: async () => { protectionAttempts++; },
      flatten: async (reason: string) => {
        flattenCalls.push(reason);
        if (authDown) throw new CoinDCXAPIError('API key expired', 401, {}, 'POST', 'positions/exit');
      },
    } as unknown as Broker;
    let safetyNow = 0;
    const safetyBackoff = new FailureBackoff({
      now: () => safetyNow, baseDelayMs: 1_000, maxDelayMs: 4_000,
      authBaseDelayMs: 1_000, authMaxDelayMs: 4_000,
    });
    const safetyEngine = new Engine({} as any, baseConfig(), safetyBroker, syntheticPrices(50, 49.99, 50.01), {} as any, {
      now: () => safetyNow,
      backoff: safetyBackoff,
      errorReporter: new RepeatedErrorReporter({ now: () => safetyNow, summaryIntervalMs: 5_000 }),
    }) as any;
    await safetyEngine.monitorStop(); // attempt #1, fails auth
    assert.equal(flattenCalls.length, 1);
    assert.equal(safetyBackoff.allow('stop-backstop'), true); // one immediate retry allowed
    await safetyEngine.monitorStop(); // attempt #2 fails, opens backoff state
    assert.equal(flattenCalls.length, 2);
    assert.equal(safetyBackoff.allow('stop-backstop'), false);
    await safetyEngine.monitorStop(); // safety net is exempt: retried immediately
    assert.equal(flattenCalls.length, 3);
    assert.equal(flattenCalls.at(-1), 'stop-backstop');
    authDown = false;
    safetyNow = 1_100; // auth recovered
    await safetyEngine.monitorStop();
    assert.equal(flattenCalls.length, 4);
    assert.equal(flattenCalls.at(-1), 'stop-backstop');
    assert.equal(safetyBackoff.allow('stop-backstop'), true);
    assert.ok(protectionAttempts === 0);
  } finally {
    log.error = realLog.error;
    log.info = realLog.info;
  }
});


test('stop-backstop retries are exempt from failure backoff while error logs stay deduped', async () => {
  let now = 0;
  const errors: { msg: string; fields: Record<string, unknown> }[] = [];
  log.error = (msg, fields) => { errors.push({ msg, fields: fields ?? {} }); };
  try {
    let flattenCalls = 0;
    const position = {
      id: 'synthetic-position-2', pair: 'B-SYNTH_USDT', side: 'long' as const, size: 0.01,
      entryPrice: 250, markPrice: 50, leverage: 3, unrealizedPnl: null,
      stopLoss: 200, takeProfit: null,
    };
    const broker = {
      isExitPending: () => false,
      getPosition: async () => position,
      ensureProtection: async () => {},
      flatten: async (reason: string) => {
        flattenCalls++;
        assert.equal(reason, 'stop-backstop');
        throw new CoinDCXAPIError('API key expired', 401, {}, 'POST', 'positions/exit');
      },
    } as unknown as Broker;
    const backoff = new FailureBackoff({
      now: () => now, baseDelayMs: 1_000, maxDelayMs: 60_000,
      authBaseDelayMs: 1_000, authMaxDelayMs: 60_000,
    });
    const engine = new Engine({} as any, baseConfig(), broker, syntheticPrices(50, 49.99, 50.01), {} as any, {
      now: () => now,
      backoff,
      errorReporter: new RepeatedErrorReporter({ now: () => now, summaryIntervalMs: 5_000 }),
    }) as any;
    for (const t of [0, 10, 20, 30, 40]) {
      now = t;
      await engine.monitorStop();
    }
    // Every monitor tick attempts the safety exit even though the backoff state is open.
    assert.equal(flattenCalls, 5);
    assert.equal(backoff.snapshot('stop-backstop')?.failures, 5);
    assert.equal(backoff.allow('stop-backstop'), false);
    // Only the first breach line and the first action failure line are emitted for 5 ticks.
    assert.equal(errors.length, 2);
    const actionError = errors.find(entry => entry.fields['who'] === 'stop-backstop');
    assert.equal(actionError?.fields['errorKind'], 'auth');
    assert.equal(actionError?.fields['retryInMs'], 0); // not delayed by backoff
    // Periodic summary still names auth and counts suppressed attempts.
    now = 5_000;
    await engine.monitorStop();
    assert.equal(flattenCalls, 6);
    const summaries = errors.filter(entry => entry.fields['repeatedErrorSummary'] === true);
    assert.equal(summaries.length, 2);
    const actionSummary = summaries.find(entry => entry.fields['who'] === 'stop-backstop');
    assert.equal(actionSummary?.fields['errorKind'], 'auth');
    assert.equal(actionSummary?.fields['totalOccurrences'], 6);
    assert.equal(actionSummary?.fields['suppressedSinceLastLog'], 5);
    assert.equal(errors.length, 4);
  } finally {
    log.error = realLog.error;
  }
});
