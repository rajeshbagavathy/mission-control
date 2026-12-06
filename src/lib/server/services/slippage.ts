import "server-only";

import type { Execution } from "@/lib/algotest/types";
import { strategyKey } from "@/lib/analytics/positions";
import { groupSlippage, slippageFills, type SlippageFill, type SlippageGroup } from "@/lib/analytics/slippage";
import {
  findSquareOff,
  groupStrategySlip,
  strategyExitFrom,
  type StrategyExit,
  type StrategySlipGroup,
} from "@/lib/analytics/strategy-slippage";
import { getBrokers, getExecutionInfo } from "@/lib/server/algotest/client";
import { getStrategyExitRows, upsertStrategyExitRows } from "@/lib/server/db";
import { executionsBetween } from "@/lib/server/services/history";

export interface SlippageReport {
  from: string;
  to: string;
  coverage: { from: string; to: string; syncedAt: string };
  brokers: { id: string; alias: string; brokerType: string }[];
  tickers: string[];
  totals: {
    fills: number;
    executions: number;
    totalRupees: number;
    entryRupees: number;
    exitRupees: number;
    avgPoints: number;
    realizedPnl: number;
    pctOfIdealPnl: number | null;
    strategySlip: number;
    strategyExits: number;
    detectionOvershoot: number;
    strategyExitsPending: number;
  };
  byBroker: (SlippageGroup & { strategySlip: number; strategyExits: number })[];
  byStrategy: (SlippageGroup & { brokers: string[]; ticker: string; strategySlip: number; strategyExits: number })[];
  byDay: { date: string; [brokerId: string]: number | string }[];
  worstFills: SlippageFill[];
  strategyExits: StrategyExit[];
  strategySlipByBroker: StrategySlipGroup[];
  strategySlipByStrategy: (StrategySlipGroup & { brokers: string[]; ticker: string })[];
}

interface Params {
  from: string;
  to: string;
  brokerIds?: string[];
  ticker?: string | null;
  force?: boolean;
}

const INFO_CONCURRENCY = 6;
/** Cap AlgoTest execution-info pulls per request; remainder fills on later refreshes. */
const INFO_FETCH_CAP = 80;

function isTerminal(e: Execution): boolean {
  return /SquaredOff/i.test(e.status);
}

async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]!);
      }
    }),
  );
  return out;
}

/** Fetch + cache square-off limit notifications for squared-off executions. */
async function loadStrategyExits(
  executions: Execution[],
): Promise<{ exits: StrategyExit[]; pending: number }> {
  const candidates = executions.filter(isTerminal);
  if (!candidates.length) return { exits: [], pending: 0 };

  // Prefer newest trade dates so "Today" fills first when a long range is open.
  const ordered = [...candidates].sort((a, b) => b.creation_ts.localeCompare(a.creation_ts));
  const cached = getStrategyExitRows(ordered.map((e) => e._id));
  const missing = ordered.filter((e) => !cached.has(e._id));
  const batch = missing.slice(0, INFO_FETCH_CAP);
  const pending = Math.max(0, missing.length - batch.length);

  if (batch.length) {
    const fetched = await mapPool(batch, INFO_CONCURRENCY, async (e) => {
      const info = await getExecutionInfo(e._id).catch(() => null);
      const parsed = info ? findSquareOff(info.notifications) : null;
      return {
        execution_id: e._id,
        has_limit: parsed ? 1 : 0,
        reason: parsed?.reason ?? null,
        limit_label: parsed?.limitLabel ?? null,
        limit_pnl: parsed?.limitPnl ?? null,
        trigger_pnl: parsed?.triggerPnl ?? null,
        at: parsed?.at ?? null,
        message: parsed?.message ?? null,
      };
    });
    upsertStrategyExitRows(fetched);
    for (const row of fetched) cached.set(row.execution_id, { ...row, synced_at: new Date().toISOString() });
  }

  const exits: StrategyExit[] = [];
  for (const e of candidates) {
    const row = cached.get(e._id);
    if (!row?.has_limit || row.limit_pnl == null || row.trigger_pnl == null || !row.reason || !row.limit_label || !row.at) {
      continue;
    }
    exits.push(
      strategyExitFrom(e, {
        reason: row.reason,
        limitLabel: row.limit_label,
        limitPnl: row.limit_pnl,
        triggerPnl: row.trigger_pnl,
        at: row.at,
        message: row.message ?? "",
      }),
    );
  }
  return { exits: exits.sort((a, b) => b.strategySlip - a.strategySlip), pending };
}

export async function buildSlippage({ from, to, brokerIds, ticker, force }: Params): Promise<SlippageReport> {
  const [{ coverage, executions: all }, brokers] = await Promise.all([executionsBetween(from, to, force), getBrokers()]);
  const executions = all.filter(
    (e) => (!brokerIds?.length || brokerIds.includes(e.broker)) && (!ticker || e.ticker === ticker),
  );
  const fills = slippageFills(executions);
  const { exits: strategyExits, pending: strategyExitsPending } = await loadStrategyExits(executions);

  const knownBrokers = new Map(brokers.map((b) => [b._id, { id: b._id, alias: b.alias, brokerType: b.broker.replace("Broker.", "") }]));
  for (const e of all) {
    if (!knownBrokers.has(e.broker)) {
      knownBrokers.set(e.broker, { id: e.broker, alias: `${e.broker_type.replace("Broker.", "")} (removed)`, brokerType: e.broker_type.replace("Broker.", "") });
    }
  }

  const [overall] = groupSlippage(fills, executions, () => "all");
  const byStrategyRaw = groupSlippage(fills, executions, (f) => f.strategy);
  const meta = new Map<string, { brokers: Set<string>; ticker: string }>();
  for (const e of executions) {
    const k = strategyKey(e.name);
    const m = meta.get(k) ?? { brokers: new Set<string>(), ticker: e.ticker };
    m.brokers.add(e.broker);
    meta.set(k, m);
  }

  const slipByBroker = new Map(groupStrategySlip(strategyExits, (x) => x.brokerId).map((g) => [g.key, g]));
  const slipByStrategy = new Map(groupStrategySlip(strategyExits, (x) => x.strategy).map((g) => [g.key, g]));
  const orderByBroker = groupSlippage(fills, executions, (f) => f.brokerId);

  const dayMap = new Map<string, { date: string; [brokerId: string]: number | string }>();
  for (const f of fills) {
    const row = dayMap.get(f.date) ?? { date: f.date };
    row[f.brokerId] = ((row[f.brokerId] as number | undefined) ?? 0) + f.rupees;
    dayMap.set(f.date, row);
  }

  const strategySlipTotal = strategyExits.reduce((s, x) => s + x.strategySlip, 0);
  const detectionTotal = strategyExits.reduce((s, x) => s + x.detectionOvershoot, 0);

  return {
    from,
    to,
    coverage,
    brokers: [...knownBrokers.values()],
    tickers: [...new Set(all.map((e) => e.ticker))].sort(),
    totals: {
      fills: fills.length,
      executions: executions.length,
      totalRupees: overall?.totalRupees ?? 0,
      entryRupees: overall?.entryRupees ?? 0,
      exitRupees: overall?.exitRupees ?? 0,
      avgPoints: overall?.avgPoints ?? 0,
      realizedPnl: overall?.grossPnl ?? 0,
      pctOfIdealPnl: overall?.slippagePctOfPnl ?? null,
      strategySlip: strategySlipTotal,
      strategyExits: strategyExits.length,
      detectionOvershoot: detectionTotal,
      strategyExitsPending,
    },
    byBroker: orderByBroker.map((g) => ({
      ...g,
      strategySlip: slipByBroker.get(g.key)?.strategySlip ?? 0,
      strategyExits: slipByBroker.get(g.key)?.exits ?? 0,
    })),
    byStrategy: byStrategyRaw.map((g) => ({
      ...g,
      brokers: [...(meta.get(g.key)?.brokers ?? [])],
      ticker: meta.get(g.key)?.ticker ?? "",
      strategySlip: slipByStrategy.get(g.key)?.strategySlip ?? 0,
      strategyExits: slipByStrategy.get(g.key)?.exits ?? 0,
    })),
    byDay: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    worstFills: [...fills].sort((a, b) => b.rupees - a.rupees).slice(0, 25),
    strategyExits: strategyExits.slice(0, 100),
    strategySlipByBroker: [...slipByBroker.values()],
    strategySlipByStrategy: [...slipByStrategy.values()].map((g) => ({
      ...g,
      brokers: [...(meta.get(g.key)?.brokers ?? [])],
      ticker: meta.get(g.key)?.ticker ?? strategyExits.find((x) => x.strategy === g.key)?.ticker ?? "",
    })),
  };
}
