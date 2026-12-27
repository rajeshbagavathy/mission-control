import "server-only";

import type { Execution } from "@/lib/algotest/types";
import { executionPnl, isLegOpen, legRealizedPnl, orphanLegs, strategyKey } from "@/lib/analytics/positions";
import { istDate, isMarketHours } from "@/lib/analytics/time";
import { getBrokers, getLiveExecutions } from "@/lib/server/algotest/client";
import type { BrokerKind } from "@/lib/server/brokers";
import { insertMarginSnapshots, upsertExecutions } from "@/lib/server/db";
import { accountFunds, type FundsSource } from "@/lib/server/services/funds";
import { marginFor, openLegs, utilizationTimeline, type MarginBreakdown, type UtilizationPoint } from "@/lib/server/services/margin";
import { retryTransient } from "@/lib/server/retry";
import { accountIndex } from "@/lib/analytics/index-book";
import { getMarks, type Marks } from "@/lib/server/services/quotes";
import { reconcile, type BrokerReconciliation } from "@/lib/server/services/reconcile";
import { getSettings } from "@/lib/server/services/settings";

const EMPTY_MARGIN = { total: 0, span: 0, exposure: 0, longPremium: 0 };

export interface BrokerSummary {
  id: string;
  alias: string;
  brokerType: string;
  brokerLoggedIn: boolean; // AlgoTest's own broker login
  brokerApi: { kind: BrokerKind | null; ok: boolean; error: string | null };
  available: number | null; // live free margin: broker API, else AlgoTest's broker query
  availableSource: FundsSource | null;
  availableUpdatedAt: string | null;
  brokerUsed: number | null; // margin the broker says is in use (broker API only)
  allocated: number | null;
  allocationSource: "manual" | "broker" | "none";
  blocked: MarginBreakdown;
  utilizationPct: number | null;
  peakBlocked: number;
  peakUtilizationPct: number | null;
  openLegs: number;
  orphanLegs: number; // still-open legs on strategies AlgoTest stopped managing (errored/stopped)
  activeExecutions: number;
  executionsToday: number;
  errorsToday: number;
  ticker: string | null;
  mixedIndex: boolean;
  mtm: number;
  realized: number;
  riskLimits: { stopLoss: number | null; target: number | null };
}

export interface ExecutionRow {
  id: string;
  name: string;
  strategy: string;
  brokerId: string;
  ticker: string;
  status: string;
  entryTime: string;
  exitTime: string;
  openLegs: number;
  orphanLegs: number;
  pnl: number;
}

export interface Overview {
  asOf: string;
  marketOpen: boolean;
  priceSource: string;
  brokers: BrokerSummary[];
  timeline: UtilizationPoint[];
  executions: ExecutionRow[];
  reconciliation: BrokerReconciliation[];
}

export async function buildOverview(): Promise<Overview> {
  const settings = getSettings();
  // AlgoTest flaps under concurrent pollers (hedges / margin-retry / activation) — retry briefly.
  const [brokers, executions] = await Promise.all([
    retryTransient("overview/getBrokers", () => getBrokers()),
    retryTransient("overview/getLiveExecutions", () => getLiveExecutions()),
  ]);
  upsertExecutions(executions);
  const [funds, reconciliation] = await Promise.all([
    Promise.all(brokers.map((b) => accountFunds(b))),
    reconcile(executions, brokers).catch((err): BrokerReconciliation[] => {
      console.error("[overview] reconcile failed:", err);
      return brokers.map((b) => ({
        brokerId: b._id,
        alias: b.alias,
        kind: null,
        enabled: false,
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
        brokerPositions: 0,
        mismatches: [],
        carryovers: [],
        rows: [],
        brokerPnl: null,
      }));
    }),
  ]);

  const open = openLegs(executions);
  const emptyMarks = (): Marks => ({ source: settings.priceSource, ltp: new Map(), impliedFut: new Map(), spot: new Map() });
  const marks = await getMarks(
    [...new Set(open.map((o) => o.leg.token))],
    [...new Set(executions.map((e) => e.ticker))],
    settings.priceSource,
    executions,
  ).catch((err) => {
    console.error("[overview] marks failed:", err);
    return emptyMarks();
  });

  const timeline = await utilizationTimeline(executions).catch((err) => {
    console.error("[overview] utilization timeline failed:", err);
    return [];
  });
  const today = istDate();

  const summaries: BrokerSummary[] = await Promise.all(
    brokers.map(async (b, i) => {
      const mine = executions.filter((e) => e.broker === b._id);
      const legs = openLegs(mine);
      const blocked = await marginFor(legs, today).catch((err) => {
        console.error(`[overview] marginFor ${b.alias} failed:`, err);
        return EMPTY_MARGIN;
      });
      const { kind, funds: f, brokerApiError: error } = funds[i];
      const available = f?.available ?? null;
      const brokerUsed = f?.used ?? null;
      const manual = settings.allocations[b._id];
      // Free margin plus margin in use, both from the same broker response.
      const allocated = manual ?? (available !== null ? available + (brokerUsed ?? blocked.total) : null);
      const usedNow = brokerUsed ?? blocked.total;
      const peakBlocked = Math.max(usedNow, ...timeline.map((p) => p.blocked[b._id] ?? 0));
      const config = b.v2_settings?.non_signal_settings?.state?.config;
      return {
        id: b._id,
        alias: b.alias,
        brokerType: b.broker.replace("Broker.", ""),
        // Broker-document timestamps are UTC without a zone suffix (logged_until reads 10:10 for a 15:40 IST cutoff).
        brokerLoggedIn: !!b.logged_until && Date.parse(`${b.logged_until}Z`) > Date.now(),
        brokerApi: { kind, ok: f?.source === "broker-api", error },
        available,
        availableSource: f?.source ?? null,
        availableUpdatedAt: f?.fetchedAt ?? null,
        brokerUsed,
        allocated,
        allocationSource: manual !== undefined ? "manual" : available !== null ? "broker" : "none",
        blocked,
        utilizationPct: allocated ? (usedNow / allocated) * 100 : null,
        peakBlocked,
        peakUtilizationPct: allocated ? (peakBlocked / allocated) * 100 : null,
        openLegs: legs.length,
        orphanLegs: mine.flatMap(orphanLegs).filter((l) => isLegOpen(l)).length,
        activeExecutions: mine.filter((e) => e.legs.some((l) => isLegOpen(l))).length,
        executionsToday: mine.length,
        errorsToday: mine.filter((e) => e.status === "StrategyStatus.Error").length,
        ticker: accountIndex(b._id, executions, today).ticker,
        mixedIndex: accountIndex(b._id, executions, today).mixed,
        mtm: mine.reduce((s, e) => s + executionPnl(e, marks.ltp), 0),
        realized: mine.reduce((s, e) => s + e.legs.reduce((t, l) => t + legRealizedPnl(l), 0), 0),
        riskLimits: { stopLoss: config?.StopLoss ?? null, target: config?.Target ?? null },
      };
    }),
  );

  if (isMarketHours()) {
    const ts = new Date().toISOString().slice(0, 16);
    insertMarginSnapshots(
      summaries.map((s) => ({
        ts,
        broker_id: s.id,
        allocated: s.allocated,
        available: s.available,
        blocked: s.blocked.total,
        open_legs: s.openLegs,
        mtm: s.mtm,
      })),
    );
  }

  return {
    asOf: new Date().toISOString(),
    marketOpen: isMarketHours(),
    priceSource: marks.source,
    brokers: summaries,
    reconciliation,
    timeline,
    executions: executions
      .map((e: Execution) => ({
        id: e._id,
        name: e.name,
        strategy: strategyKey(e.name),
        brokerId: e.broker,
        ticker: e.ticker,
        status: e.status.replace("StrategyStatus.", ""),
        entryTime: e.entry_time,
        exitTime: e.exit_time,
        openLegs: e.legs.filter((l) => isLegOpen(l)).length,
        orphanLegs: orphanLegs(e).filter((l) => isLegOpen(l)).length,
        pnl: executionPnl(e, marks.ltp),
      }))
      .sort((a, b) => a.entryTime.localeCompare(b.entryTime)),
  };
}
