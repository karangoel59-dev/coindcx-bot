/**
 * Startup process + effective non-secret config audit.
 *
 * The whitelist below is deliberate: API keys/secrets and any balance-related
 * fields never enter this record. It is logged once at startup so the running
 * configuration is visible without reading the environment or dashboard.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import { currentLogPath } from './logger.js';
import { repoRoot } from './paths.js';

export interface StartupContext {
  pid?: number;
  cwd?: string;
  version?: string;
  logPath?: string;
  lockPath?: string;
}

export function packageVersion(root: string = repoRoot()): string {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch {
    // Fall through to unknown; startup logging must never fail because of metadata.
  }
  return 'unknown';
}

export function strategyParams(cfg: Config): Record<string, unknown> {
  switch (cfg.strategy) {
    case 'ema-cross':
      return { emaFast: cfg.emaFast, emaSlow: cfg.emaSlow };
    case 'donchian-breakout':
      return {
        entryPeriod: cfg.donchianEntryPeriod,
        exitPeriod: cfg.donchianExitPeriod,
        allowShorts: cfg.allowShorts,
      };
    case 'supertrend':
      return {
        period: cfg.supertrendPeriod,
        multiplier: cfg.supertrendMultiplier,
        allowShorts: cfg.allowShorts,
      };
    case 'rsi2-reversion':
      return {
        rsiPeriod: cfg.rsiPeriod,
        oversold: cfg.rsiOversold,
        overbought: cfg.rsiOverbought,
        trendSmaPeriod: cfg.rsiTrendSmaPeriod,
        exitSmaPeriod: cfg.rsiExitSmaPeriod,
        allowShorts: cfg.allowShorts,
      };
    case 'macd-trend':
      return {
        fastPeriod: cfg.macdFast,
        slowPeriod: cfg.macdSlow,
        signalPeriod: cfg.macdSignal,
        trendSmaPeriod: cfg.macdTrendSmaPeriod,
        allowShorts: cfg.allowShorts,
      };
    case 'trend-vote':
      return {
        lookbacks: [...cfg.trendVoteLookbacks],
        entry: cfg.trendVoteEntry,
        allowShorts: cfg.allowShorts,
      };
    case 'always-long':
      return {};
  }
}

export function effectiveConfigRecord(cfg: Config, ctx: StartupContext = {}): Record<string, unknown> {
  return {
    pid: ctx.pid ?? process.pid,
    cwd: ctx.cwd ?? process.cwd(),
    version: ctx.version ?? packageVersion(),
    logPath: ctx.logPath ?? currentLogPath(),
    lockPath: ctx.lockPath ?? null,
    dashboardPort: cfg.dashboardPort,
    mode: cfg.mode,
    dryRun: cfg.dryRun,
    pair: cfg.pair,
    strategy: cfg.strategy,
    strategyParams: strategyParams(cfg),
    candleInterval: cfg.candleInterval,
    leverage: cfg.leverage,
    marginType: cfg.marginType,
    riskPercent: cfg.riskPercent,
    stopLossPct: cfg.stopLossPct,
    takeProfitPct: cfg.takeProfitPct ?? null,
    maxOrderQuantity: cfg.maxOrderQuantity ?? null,
    maxOrderNotional: cfg.maxOrderNotional ?? null,
    maxSlippagePct: cfg.maxSlippagePct,
    stopOverrunTolerance: cfg.stopOverrunTolerance,
    warmupCandles: cfg.warmupCandles,
  };
}
