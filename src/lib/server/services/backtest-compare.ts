import "server-only";

import type { AlgoBroker, BacktestLeg, BacktestTrade, Execution, ExecutionLeg, PortfolioBacktest, PortfolioStrategy, TradeFill } from "@/lib/algotest/types";
import { strategyKey } from "@/lib/analytics/positions";
import { istDate } from "@/lib/analytics/time";
import {
  getBacktestQuota,
  getBrokers,
  getExitedExecutions,
  getPortfolio,
  getPortfolioBacktest,
  startPortfolioBacktest,
  type AlgoUserQuota,
} from "@/lib/server/algotest/client";
import { latestBacktestDate } from "@/lib/server/algotest/prices";
import { kvGet, kvSet } from "@/lib/server/db";
import { defaultLotRatio, lotsFor } from "@/lib/server/services/portfolio-activation";
import { getSettings } from "@/lib/server/services/settings";

/**
 * Backtest vs live: runs a fresh AlgoTest backtest of a portfolio for one day and lines it up,
 * strategy by strategy and leg by leg, with what actually executed (AlgoTest's History).
 * Backtest P&L is per lot with no slippage; live P&L is before brokerage and charges.
 */

const REPORTS_KEY = "bt_compare_reports";
const MAX_REPORTS = 20;
const POLL_MS = 3_000;
const POLL_TIMEOUT_MS = 4 * 60_000;
const ENTRY_LATE_SEC = 60;
const EXIT_GAP_SEC = 5 * 60;

export type ExecOutcome = "filled" | "partial" | "rejected";
export type LegStatus = "filled" | "not-filled" | "reentry-not-triggered";
export type StrategyFlag =
  | "no-backtest-trade"
  | "no-live-trade"
  | "not-traded"
  | "backtest-error"
  | "rejected"
  | "partial"
  | "retried"
  | "fewer-lots"
  | "strike-mismatch"
  | "entry-late"
  | "exit-early"
  | "exit-late";

export interface BacktestLegView {
  option: string;
  strike: number;
  side: "Buy" | "Sell";
  lotSize: number;
  entryTime: string; // HH:MM:SS IST
  entryPrice: number;
  exitTime: string;
  exitPrice: number;
  perLotPnl: number;
}

export interface LegCompare {
  legId: string;
  option: string;
  strike: number;
  side: "Buy" | "Sell";
  status: LegStatus;
  lots: number;
  qty: number;
  entry: { time: string; price: number; triggerTime: string; triggerPrice: number; spot: number } | null;
  exit: { time: string; price: number; triggerTime: string | null; triggerPrice: number | null } | null;
  notFilledTrigger: { time: string; price: number } | null; // entry signal that never filled
  bt: { strike: number; entryTime: string; entryPrice: number; exitTime: string; exitPrice: number } | null;
  strikeMatch: boolean | null;
  entryDelaySec: number | null; // live fill minus backtest entry
  exitDelaySec: number | null;
  /** Per unit, positive = worse than the backtest. Only when strikes match. */
  entrySlip: number | null;
  exitSlip: number | null;
  /** Per unit, AlgoTest's own signal price to the broker fill; positive = worse. */
  entrySignalSlip: number | null;
  exitSignalSlip: number | null;
  forcedExit: boolean; // squared off because another leg of the same execution failed to fill
  livePnl: number;
  btPnlSameLots: number | null;
}

export interface ExecCompare {
  id: string;
  attempt: number;
  createdAt: string; // HH:MM:SS
  status: string;
  outcome: ExecOutcome;
  lots: number;
  livePnl: number;
  legs: LegCompare[];
}

/** Contributions to (live - backtest at planned lots); negative = cost. They add up exactly. */
export interface Breakdown {
  missedLots: number;
  partialExecutions: number;
  strikeMismatch: number;
  entrySlippage: number;
  exitSlippage: number;
  unmatchedLegs: number;
}

export interface Pnl {
  btPlanned: number;
  btFilled: number;
  live: number;
}

export interface StrategyCompare {
  strategyId: string;
  name: string;
  key: string;
  plannedLots: number;
  filledLots: number;
  flags: StrategyFlag[];
  backtest: {
    entryTime: string;
    exitTime: string;
    spotAtEntry: number;
    spotAtExit: number;
    perLotPnl: number;
    legs: BacktestLegView[];
  } | null;
  live: { entryTime: string | null; exitTime: string | null; spotAtEntry: number | null };
  executions: ExecCompare[];
  pnl: Pnl;
  breakdown: Breakdown;
}

export interface AccountStats {
  strategies: number;
  traded: number;
  noLiveTrade: number;
  noBacktestTrade: number;
  executions: number;
  rejectedExecutions: number;
  partialExecutions: number;
  retriedStrategies: number;
  strikeMismatches: number;
  avgEntryDelaySec: number | null;
  avgExitDelaySec: number | null;
  avgEntrySlip: number | null;
  avgExitSlip: number | null;
  avgSignalSlip: number | null;
}

export interface AccountCompare {
  brokerId: string;
  alias: string;
  brokerType: string;
  pnl: Pnl;
  breakdown: Breakdown;
  stats: AccountStats;
  strategies: StrategyCompare[];
  otherExecutions: string[]; // strategies traded that day on this account outside the portfolio
}

export interface CompareReport {
  id: string;
  createdAt: string;
  status: "running" | "done" | "error";
  step: string;
  error: string | null;
  portfolioId: string;
  portfolioName: string | null;
  date: string;
  brokerFilter: string; // broker id or "all"
  backtest: { ids: string[]; ranAt: string } | null;
  quota: AlgoUserQuota | null;
  accounts: AccountCompare[];
}

export interface CompareSummary {
  id: string;
  createdAt: string;
  status: CompareReport["status"];
  error: string | null;
  portfolioName: string | null;
  date: string;
  accounts: { alias: string; pnl: Pnl }[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const emptyBreakdown = (): Breakdown => ({ missedLots: 0, partialExecutions: 0, strikeMismatch: 0, entrySlippage: 0, exitSlippage: 0, unmatchedLegs: 0 });
const sumBreakdown = (a: Breakdown, b: Breakdown): Breakdown => ({
  missedLots: a.missedLots + b.missedLots,
  partialExecutions: a.partialExecutions + b.partialExecutions,
  strikeMismatch: a.strikeMismatch + b.strikeMismatch,
  entrySlippage: a.entrySlippage + b.entrySlippage,
  exitSlippage: a.exitSlippage + b.exitSlippage,
  unmatchedLegs: a.unmatchedLegs + b.unmatchedLegs,
});
const roundBreakdown = (b: Breakdown): Breakdown =>
  Object.fromEntries(Object.entries(b).map(([k, v]) => [k, round2(v)])) as unknown as Breakdown;
const avg = (xs: number[]) => (xs.length ? round2(xs.reduce((s, x) => s + x, 0) / xs.length) : null);

const hms = (sec: number) =>
  `${String(Math.floor(sec / 3600)).padStart(2, "0")}:${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}:${String(Math.round(sec % 60)).padStart(2, "0")}`;
/** "2026-10-30 10:15:30.674000" -> seconds after midnight */
const secOf = (ts: string) => {
  const [h, m, s] = ts.slice(11, 19).split(":").map(Number);
  return h * 3600 + m * 60 + s;
};
const clockOf = (ts: string) => ts.slice(11, 19);
const isFilled = (t: TradeFill | null | undefined): t is TradeFill => !!t && t.price > 0 && t.quantity > 0;
const sideOf = (leg: ExecutionLeg): "Buy" | "Sell" => (leg.position === "PositionType.Sell" ? "Sell" : "Buy");
const sign = (side: "Buy" | "Sell") => (side === "Sell" ? -1 : 1);
/** Per unit, positive = the live price was worse than `reference` for this side of the trade. */
const adverse = (side: "Buy" | "Sell", opening: boolean, reference: number, actual: number) =>
  (side === "Sell") === opening ? reference - actual : actual - reference;

function legStatus(leg: ExecutionLeg): LegStatus {
  const en = leg.entry_trade;
  if (isFilled(en)) return "filled";
  return leg.entry_trade?.trigger_timestamp ? "not-filled" : "reentry-not-triggered";
}

function backtestLegs(trades: BacktestTrade[]): BacktestLegView[] {
  return trades
    .flatMap((t) => t[6])
    .map((l: BacktestLeg) => {
      const side = l[3] < 0 ? "Sell" : "Buy";
      return {
        option: l[8],
        strike: l[9],
        side,
        lotSize: l[2],
        entryTime: hms(l[5]),
        entryPrice: l[0],
        exitTime: hms(l[7]),
        exitPrice: l[1],
        perLotPnl: round2(sign(side) * (l[1] - l[0]) * l[2]),
      } satisfies BacktestLegView;
    })
    .sort((a, b) => a.entryTime.localeCompare(b.entryTime));
}

const secOfClock = (hhmmss: string) => {
  const [h, m, s] = hhmmss.split(":").map(Number);
  return h * 3600 + m * 60 + s;
};

function compareExecution(e: Execution, attempt: number, btLegs: BacktestLegView[]): { exec: ExecCompare; breakdown: Breakdown } {
  const legs = e.legs.filter((l) => l.entry_trade || l.exit_trade);
  const statuses = legs.map(legStatus);
  const filledCount = statuses.filter((s) => s === "filled").length;
  const outcome: ExecOutcome = filledCount === 0 ? "rejected" : statuses.includes("not-filled") ? "partial" : "filled";
  const lots = Math.max(0, ...legs.map((l) => l.quantity / l.lot_size));
  const used = new Set<number>();
  const breakdown = emptyBreakdown();

  const compared = legs.map((leg, i): LegCompare => {
    const side = sideOf(leg);
    const status = statuses[i];
    const en = leg.entry_trade;
    const ex = leg.exit_trade;
    const base: LegCompare = {
      legId: leg.id,
      option: leg.option,
      strike: leg.strike,
      side,
      status,
      lots: leg.quantity / leg.lot_size,
      qty: leg.quantity,
      entry: null,
      exit: null,
      notFilledTrigger: status === "not-filled" && en ? { time: clockOf(en.trigger_timestamp), price: en.trigger_price } : null,
      bt: null,
      strikeMatch: null,
      entryDelaySec: null,
      exitDelaySec: null,
      entrySlip: null,
      exitSlip: null,
      entrySignalSlip: null,
      exitSignalSlip: null,
      forcedExit: false,
      livePnl: 0,
      btPnlSameLots: null,
    };
    if (status !== "filled" || !isFilled(en)) return base;

    const qty = en.quantity;
    const exitFilled = isFilled(ex);
    const exitPrice = exitFilled ? ex.price : (leg.last_saw_price ?? en.price);
    const livePnl = sign(side) * (exitPrice - en.price) * qty;
    const forcedExit = outcome === "partial";

    const candidates = btLegs.map((b, j) => ({ b, j })).filter(({ b, j }) => !used.has(j) && b.option === leg.option && b.side === side);
    const pick = candidates.find(({ b }) => b.strike === leg.strike) ?? candidates[0];
    if (pick) used.add(pick.j);
    const b = pick?.b ?? null;
    const strikeMatch = b ? b.strike === leg.strike : null;
    const legLots = qty / leg.lot_size;
    const btPnlSameLots = b ? b.perLotPnl * legLots : null;

    if (outcome === "filled") {
      if (!b) breakdown.unmatchedLegs += livePnl;
      else if (!strikeMatch) breakdown.strikeMismatch += livePnl - btPnlSameLots!;
      else {
        breakdown.entrySlippage -= adverse(side, true, b.entryPrice, en.price) * qty;
        breakdown.exitSlippage -= adverse(side, false, b.exitPrice, exitPrice) * qty;
      }
    }

    return {
      ...base,
      lots: legLots,
      qty,
      entry: {
        time: clockOf(en.traded_timestamp),
        price: round2(en.price),
        triggerTime: clockOf(en.trigger_timestamp),
        triggerPrice: round2(en.trigger_price),
        spot: en.underlying_at_trade,
      },
      exit: exitFilled
        ? { time: clockOf(ex.traded_timestamp), price: round2(ex.price), triggerTime: ex.trigger_timestamp ? clockOf(ex.trigger_timestamp) : null, triggerPrice: ex.trigger_price ? round2(ex.trigger_price) : null }
        : null,
      bt: b ? { strike: b.strike, entryTime: b.entryTime, entryPrice: b.entryPrice, exitTime: b.exitTime, exitPrice: b.exitPrice } : null,
      strikeMatch,
      entryDelaySec: b ? secOf(en.traded_timestamp) - secOfClock(b.entryTime) : null,
      exitDelaySec: b && exitFilled && !forcedExit ? secOf(ex.traded_timestamp) - secOfClock(b.exitTime) : null,
      entrySlip: b && strikeMatch ? round2(adverse(side, true, b.entryPrice, en.price)) : null,
      exitSlip: b && strikeMatch && exitFilled && !forcedExit ? round2(adverse(side, false, b.exitPrice, ex.price)) : null,
      entrySignalSlip: round2(adverse(side, true, en.trigger_price, en.price)),
      exitSignalSlip: exitFilled && ex.trigger_price ? round2(adverse(side, false, ex.trigger_price, ex.price)) : null,
      forcedExit,
      livePnl: round2(livePnl),
      btPnlSameLots: btPnlSameLots !== null ? round2(btPnlSameLots) : null,
    };
  });

  if (outcome === "filled") {
    // Backtest legs this execution never traded (e.g. a re-entry that didn't happen live).
    btLegs.forEach((b, j) => {
      if (!used.has(j)) breakdown.unmatchedLegs -= b.perLotPnl * lots;
    });
  }
  const livePnl = compared.reduce((s, l) => s + l.livePnl, 0);
  if (outcome !== "filled") breakdown.partialExecutions += livePnl;

  return {
    exec: { id: e._id, attempt, createdAt: clockOf(e.creation_ts), status: e.status.replace("StrategyStatus.", ""), outcome, lots, livePnl: round2(livePnl), legs: compared },
    breakdown,
  };
}

function compareStrategy(
  s: PortfolioStrategy,
  item: PortfolioBacktest["results"][number] | undefined,
  ymd: number,
  execs: Execution[],
  fallbackLots: number,
): StrategyCompare {
  const trades = item?.results?.trade_wise_results?.filter((t) => t[0] === ymd) ?? [];
  const btLegs = backtestLegs(trades);
  const perLotPnl = round2(btLegs.reduce((sum, l) => sum + l.perLotPnl, 0));
  const backtest = trades.length
    ? {
        entryTime: hms(trades[0][1]),
        exitTime: hms(trades[trades.length - 1][4]),
        spotAtEntry: trades[0][2],
        spotAtExit: trades[trades.length - 1][5],
        perLotPnl,
        legs: btLegs,
      }
    : null;

  const sorted = [...execs].sort((a, b) => a.creation_ts.localeCompare(b.creation_ts));
  const results = sorted.map((e, i) => compareExecution(e, i + 1, btLegs));
  const executions = results.map((r) => r.exec);
  const plannedLots = executions[0]?.lots || fallbackLots;
  const filledLots = executions.filter((e) => e.outcome === "filled").reduce((sum, e) => sum + e.lots, 0);
  const live = round2(executions.reduce((sum, e) => sum + e.livePnl, 0));
  const pnl: Pnl = { btPlanned: round2(perLotPnl * plannedLots), btFilled: round2(perLotPnl * filledLots), live };

  const breakdown = results.reduce((acc, r) => sumBreakdown(acc, r.breakdown), emptyBreakdown());
  breakdown.missedLots = perLotPnl * (filledLots - plannedLots);

  const filledLegs = executions.filter((e) => e.outcome === "filled").flatMap((e) => e.legs.filter((l) => l.status === "filled"));
  const allFilledLegs = executions.flatMap((e) => e.legs.filter((l) => l.status === "filled"));
  const firstEntry = allFilledLegs.map((l) => l.entry!.time).sort()[0] ?? null;
  const lastExit = allFilledLegs.flatMap((l) => (l.exit ? [l.exit.time] : [])).sort().at(-1) ?? null;

  const flags: StrategyFlag[] = [];
  if (!item || item.status !== "completed") flags.push("backtest-error");
  if (!backtest && !executions.length) flags.push("not-traded");
  else if (!backtest) flags.push("no-backtest-trade");
  else if (!executions.length) flags.push("no-live-trade");
  if (executions.some((e) => e.outcome === "rejected")) flags.push("rejected");
  if (executions.some((e) => e.outcome === "partial")) flags.push("partial");
  if (executions.length > 1) flags.push("retried");
  if (executions.length && filledLots < plannedLots) flags.push("fewer-lots");
  if (allFilledLegs.some((l) => l.strikeMatch === false)) flags.push("strike-mismatch");
  if (filledLegs.some((l) => l.entryDelaySec !== null && l.entryDelaySec > ENTRY_LATE_SEC)) flags.push("entry-late");
  if (filledLegs.some((l) => l.exitDelaySec !== null && l.exitDelaySec < -EXIT_GAP_SEC)) flags.push("exit-early");
  if (filledLegs.some((l) => l.exitDelaySec !== null && l.exitDelaySec > EXIT_GAP_SEC)) flags.push("exit-late");

  return {
    strategyId: s._id,
    name: s.name,
    key: strategyKey(s.name),
    plannedLots,
    filledLots,
    flags,
    backtest,
    live: { entryTime: firstEntry, exitTime: lastExit, spotAtEntry: allFilledLegs[0]?.entry?.spot ?? null },
    executions,
    pnl,
    breakdown: roundBreakdown(breakdown),
  };
}

function accountStats(strategies: StrategyCompare[]): AccountStats {
  const execs = strategies.flatMap((s) => s.executions);
  const cleanLegs = execs.filter((e) => e.outcome === "filled").flatMap((e) => e.legs.filter((l) => l.status === "filled"));
  const allLegs = execs.flatMap((e) => e.legs.filter((l) => l.status === "filled"));
  const pick = (f: (l: LegCompare) => number | null) => cleanLegs.flatMap((l) => (f(l) === null ? [] : [f(l)!]));
  return {
    strategies: strategies.length,
    traded: strategies.filter((s) => s.executions.length).length,
    noLiveTrade: strategies.filter((s) => s.flags.includes("no-live-trade")).length,
    noBacktestTrade: strategies.filter((s) => s.flags.includes("no-backtest-trade")).length,
    executions: execs.length,
    rejectedExecutions: execs.filter((e) => e.outcome === "rejected").length,
    partialExecutions: execs.filter((e) => e.outcome === "partial").length,
    retriedStrategies: strategies.filter((s) => s.flags.includes("retried")).length,
    strikeMismatches: allLegs.filter((l) => l.strikeMatch === false).length,
    avgEntryDelaySec: avg(pick((l) => l.entryDelaySec)),
    avgExitDelaySec: avg(pick((l) => l.exitDelaySec)),
    avgEntrySlip: avg(pick((l) => l.entrySlip)),
    avgExitSlip: avg(pick((l) => l.exitSlip)),
    avgSignalSlip: avg(allLegs.flatMap((l) => [l.entrySignalSlip, l.exitSignalSlip].filter((x): x is number => x !== null))),
  };
}

function buildAccount(
  broker: AlgoBroker,
  strategies: PortfolioStrategy[],
  backtest: PortfolioBacktest,
  ourIds: Set<string>,
  ymd: number,
  executions: Execution[],
): AccountCompare {
  const ratio = getSettings().lotRatios[broker._id] ?? defaultLotRatio(broker.broker);
  const mine = executions.filter((e) => e.broker === broker._id);
  const ids = new Set(strategies.map((s) => s._id));
  const rows = strategies.map((s) =>
    compareStrategy(
      s,
      backtest.results.find((r) => r.item_id === s._id && ourIds.has(r._id)),
      ymd,
      mine.filter((e) => e.strategy_id === s._id),
      lotsFor(s.multiplier, ratio),
    ),
  );
  const pnl = rows.reduce<Pnl>((acc, r) => ({ btPlanned: acc.btPlanned + r.pnl.btPlanned, btFilled: acc.btFilled + r.pnl.btFilled, live: acc.live + r.pnl.live }), { btPlanned: 0, btFilled: 0, live: 0 });
  return {
    brokerId: broker._id,
    alias: broker.alias,
    brokerType: broker.broker.replace("Broker.", ""),
    pnl: { btPlanned: round2(pnl.btPlanned), btFilled: round2(pnl.btFilled), live: round2(pnl.live) },
    breakdown: roundBreakdown(rows.reduce((acc, r) => sumBreakdown(acc, r.breakdown), emptyBreakdown())),
    stats: accountStats(rows),
    strategies: rows,
    otherExecutions: [...new Set(mine.filter((e) => !ids.has(e.strategy_id)).map((e) => strategyKey(e.name)))].sort(),
  };
}

async function waitForBacktest(portfolioId: string, ids: Set<string>): Promise<PortfolioBacktest> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const run = await getPortfolioBacktest(portfolioId);
    // While running, the response can omit results entirely.
    run.results ??= [];
    const ours = run.results.filter((r) => ids.has(r._id)).length;
    if (run.status === "failed") throw new Error("AlgoTest reported the backtest as failed");
    if (run.status !== "running" && ours === ids.size) return run;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error("The backtest didn't finish within 4 minutes");
}

// ---- report store ----

function loadReports(): CompareReport[] {
  return kvGet<CompareReport[]>(REPORTS_KEY) ?? [];
}

function saveReport(report: CompareReport): void {
  const rest = loadReports().filter((r) => r.id !== report.id);
  kvSet(REPORTS_KEY, [report, ...rest].slice(0, MAX_REPORTS));
}

export function getReport(id: string): CompareReport | null {
  return loadReports().find((r) => r.id === id) ?? null;
}

export function listReports(): CompareSummary[] {
  return loadReports().map((r) => ({
    id: r.id,
    createdAt: r.createdAt,
    status: r.status,
    error: r.error,
    portfolioName: r.portfolioName,
    date: r.date,
    accounts: r.accounts.map((a) => ({ alias: a.alias, pnl: a.pnl })),
  }));
}

/** Validates the inputs, records a running report and finishes it in the background. */
export async function startComparison(portfolioId: string, date: string, brokerFilter: string): Promise<CompareReport> {
  if (date > istDate()) throw new Error("That date is in the future");
  const latest = await latestBacktestDate();
  if (date > latest) throw new Error(`AlgoTest's backtest data only goes up to ${latest} so far - try again later`);
  if (loadReports().some((r) => r.status === "running" && Date.now() - Date.parse(r.createdAt) < POLL_TIMEOUT_MS + 60_000)) {
    throw new Error("Another comparison is still running");
  }

  const report: CompareReport = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    status: "running",
    step: "Loading portfolio",
    error: null,
    portfolioId,
    portfolioName: null,
    date,
    brokerFilter,
    backtest: null,
    quota: null,
    accounts: [],
  };
  saveReport(report);
  void runComparison(report);
  return report;
}

async function runComparison(report: CompareReport): Promise<void> {
  const step = (s: string, patch: Partial<CompareReport> = {}) => {
    Object.assign(report, { step: s, ...patch });
    saveReport(report);
  };
  try {
    const [portfolio, brokers] = await Promise.all([getPortfolio(report.portfolioId), getBrokers()]);
    const strategies = portfolio.strategies.filter((s) => s.checked);
    step("Running backtest", { portfolioName: portfolio.name });

    const started = await startPortfolioBacktest(report.portfolioId, report.date, report.date);
    const ids = new Set(started.backtest_ids ?? []);
    if (!ids.size) throw new Error(`AlgoTest didn't start a backtest: ${started.msg ?? "no backtest ids"}`);
    const backtest = await waitForBacktest(report.portfolioId, ids);
    step("Fetching live trades", { backtest: { ids: [...ids], ranAt: new Date().toISOString() } });

    const [executions, quota] = await Promise.all([
      getExitedExecutions(`${report.date}T00:00`, `${report.date}T23:59`),
      getBacktestQuota().catch(() => null),
    ]);
    step("Comparing", { quota });

    const ids2 = new Set(strategies.map((s) => s._id));
    const traded = new Set(executions.filter((e) => ids2.has(e.strategy_id)).map((e) => e.broker));
    const selected =
      report.brokerFilter === "all" ? brokers.filter((b) => traded.has(b._id)) : brokers.filter((b) => b._id === report.brokerFilter);
    if (!selected.length && report.brokerFilter !== "all") throw new Error("That broker account no longer exists in AlgoTest");

    const ymd = Number(report.date.replaceAll("-", ""));
    step("Done", {
      status: "done",
      accounts: selected.map((b) => buildAccount(b, strategies, backtest, ids, ymd, executions)),
    });
  } catch (err) {
    step("Failed", { status: "error", error: err instanceof Error ? err.message : String(err) });
  }
}
