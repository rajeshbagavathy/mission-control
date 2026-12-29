import "server-only";

import { istDate, istMinute } from "@/lib/analytics/time";
import type { Execution, PortfolioStrategy } from "@/lib/algotest/types";
import {
  AlgoApiError,
  getBrokers,
  getLiveExecutions,
  getPortfolio,
  getStrategyExecutionConfig,
  saveStrategyExecutionConfig,
  startExecution,
} from "@/lib/server/algotest/client";
import { ensureBrokersLoggedIn } from "@/lib/server/algotest/broker-login";
import { executionTimes } from "@/lib/server/algotest/prices";
import { kindFor } from "@/lib/server/brokers";
import { kvGet, kvSet } from "@/lib/server/db";
import { getSettings } from "@/lib/server/services/settings";

// One portfolio, sized for the biggest account, activated on several accounts: each
// account gets ceil(portfolio lots x its ratio). AlgoTest takes one POST per strategy
// with a { brokerId: lots } map, the same call its "Select Broker" popup makes.

const DEPLOY_OPEN = 8 * 60;
const DEPLOY_CLOSE = 15 * 60 + 40;
const RUNS_KEY = "portfolio_activations";
const MAX_RUNS = 30;

// Per-leg order settings used by every strategy configured by hand so far.
const LIMIT_10PCT = { Type: "BufferType.Percentage", Value: { TriggerBuffer: 0, LimitBuffer: 10 } };
export const DEFAULT_LEG_CONFIG = {
  ProductType: "ProductType.NRML",
  EntryOrder: { Type: "OrderType.Limit", Value: { Buffer: LIMIT_10PCT, Modification: { MarketOrderAfter: 10 } } },
  ExitOrder: {
    Type: "OrderType.Limit",
    Value: { Buffer: LIMIT_10PCT, Modification: { ModificationFrequency: 5, ContinuousMonitoring: "True", MarketOrderAfter: 10 } },
  },
  ReferenceForTgtSL: "PriceReferenceType.Trigger",
  EntryDelay: 0,
};
const NO_WEEKDAYS = { monday: false, tuesday: false, wednesday: false, thursday: false, friday: false, saturday: false, sunday: false };

export interface ActivationAccount {
  id: string;
  alias: string;
  brokerType: string;
  loggedIn: boolean;
  ratio: number;
  settingsRatio: number;
  linkedWith: string[]; // other broker _ids of the same account
}

export type CellStatus = "ready" | "already-active" | "zero-lots" | "linked" | "held-for-hedge";

export interface ActivationCell {
  brokerId: string;
  lots: number;
  status: CellStatus;
  partnerId?: string; // "linked": the linked account this strategy goes to instead
}

export interface ActivationRow {
  strategyId: string;
  name: string;
  underlying: string;
  multiplier: number;
  dte: number[];
  entry: string; // "HH:MM"
  exit: string;
  cells: ActivationCell[];
}

export interface ActivationPreview {
  portfolioId: string;
  name: string;
  url: string;
  accounts: ActivationAccount[];
  strategies: ActivationRow[];
  uncheckedCount: number;
  windowOpen: boolean;
  generatedAt: string;
  now: string; // "HH:MM" IST
}

export interface ActivationResult {
  strategyId: string;
  name: string;
  brokers: Record<string, number>;
  skipped: { brokerId: string; status: CellStatus }[];
  configSaved: boolean;
  ok: boolean;
  error: string | null;
}

export interface ActivationRun {
  at: string;
  portfolioId: string;
  portfolioName: string;
  accounts: { id: string; alias: string; ratio: number }[];
  results: ActivationResult[];
}

export function parsePortfolioId(input: string): string | null {
  const m = input.trim().match(/portfolio\/(?:edit\/)?([0-9a-f]{24})\b/i) ?? input.trim().match(/^([0-9a-f]{24})$/i);
  return m ? m[1].toLowerCase() : null;
}

/** Fractions round up: 5 lots at 0.5x is 3. */
export function lotsFor(multiplier: number, ratio: number): number {
  return Math.max(0, Math.ceil(multiplier * ratio - 1e-9));
}

/** The XTS account (~70L) runs the portfolio as written; the ~40L accounts run half. */
export function defaultLotRatio(algoBrokerType: string): number {
  return kindFor(algoBrokerType) === "xts" ? 1 : 0.5;
}

const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** A cancelled AlgoTest execution that never filled can be activated again later the same day. */
function entered(execution: Execution): boolean {
  return (execution.legs ?? []).some((leg) => !!leg.entry_trade || leg.status === 1 || leg.status === 2);
}

function countsAsActivatedToday(execution: Execution, today: string): boolean {
  if (execution.creation_ts.slice(0, 10) !== today) return false;
  if (execution.status === "StrategyStatus.Error" || execution.status === "Error") return false;
  if ((execution.status === "StrategyStatus.Stopped" || execution.status === "Stopped") && !entered(execution)) return false;
  return true;
}

export function deployWindowOpen(): boolean {
  const [h, m] = istMinute().slice(11).split(":").map(Number);
  const mins = h * 60 + m;
  return mins >= DEPLOY_OPEN && mins < DEPLOY_CLOSE;
}

async function loadPortfolio(id: string) {
  try {
    return await getPortfolio(id);
  } catch (err) {
    if (err instanceof AlgoApiError && (err.status === 404 || err.status === 400)) {
      throw new Error(`Portfolio ${id} was not found on AlgoTest (or isn't yours).`);
    }
    throw err;
  }
}

/**
 * Linked accounts are one account split across brokers: each strategy goes to just one member
 * (one AlgoTest credit, full lots), walking the day in entry order and handing each strategy to
 * the member with the fewest lots on that index so far, taking turns on ties. Depends only on the
 * portfolio and what's already active, so every preview - manual or auto-activation - agrees.
 */
function assignLinked(strategies: ActivationRow[], members: string[]): void {
  if (members.length < 2) return;
  const load = new Map<string, number>();
  const loadOf = (id: string, underlying: string) => load.get(`${id}|${underlying}`) ?? 0;
  let turn = 0;
  for (const row of strategies) {
    const cells = row.cells.filter((c) => members.includes(c.brokerId));
    let owner = cells.find((c) => c.status === "already-active")?.brokerId;
    if (!owner) {
      const order = members.map((_, i) => members[(turn + i) % members.length]);
      owner = order.reduce((best, id) => (loadOf(id, row.underlying) < loadOf(best, row.underlying) ? id : best));
    }
    turn = (members.indexOf(owner) + 1) % members.length;
    const ownerCell = cells.find((c) => c.brokerId === owner)!;
    load.set(`${owner}|${row.underlying}`, loadOf(owner, row.underlying) + ownerCell.lots);
    for (const c of cells) {
      if (c.brokerId === owner || c.status === "already-active") continue;
      c.status = "linked";
      c.partnerId = owner;
    }
  }
}

/** `ratios` overrides the Settings ratio per broker _id for this run (e.g. 1x for a portfolio already sized for a small account). */
export async function previewActivation(portfolioId: string, ratios: Record<string, number> = {}): Promise<ActivationPreview> {
  const [portfolio, brokers, executions] = await Promise.all([loadPortfolio(portfolioId), getBrokers(), getLiveExecutions()]);
  const { lotRatios, linkedAccounts } = getSettings();
  const today = istDate();

  const accounts: ActivationAccount[] = brokers
    .filter((b) => b.configured)
    .map((b) => ({ b, settingsRatio: lotRatios[b._id] ?? defaultLotRatio(b.broker) }))
    .sort((x, y) => y.settingsRatio - x.settingsRatio || x.b.alias.localeCompare(y.b.alias))
    .map(({ b, settingsRatio }) => ({
      id: b._id,
      alias: b.alias,
      brokerType: b.broker.replace("Broker.", ""),
      // Broker-document timestamps are UTC without a zone suffix.
      loggedIn: !!b.logged_until && Date.parse(`${b.logged_until}Z`) > Date.now(),
      ratio: ratios[b._id] ?? settingsRatio,
      settingsRatio,
      linkedWith: (linkedAccounts.find((g) => g.includes(b._id)) ?? []).filter((id) => id !== b._id),
    }));

  const activeToday = new Set(
    executions.filter((e) => countsAsActivatedToday(e, today)).map((e) => `${e.strategy_id}|${e.broker}`),
  );

  const checked = portfolio.strategies.filter((s) => s.checked);
  const strategies = checked
    .map((s): ActivationRow => ({
      strategyId: s._id,
      name: s.name,
      underlying: s.underlying,
      multiplier: s.multiplier,
      dte: s.dte,
      entry: hhmm(s.entry_time),
      exit: hhmm(s.exit_time),
      cells: accounts.map((a) => {
        const lots = lotsFor(s.multiplier, a.ratio);
        const status: CellStatus = activeToday.has(`${s._id}|${a.id}`) ? "already-active" : lots === 0 ? "zero-lots" : "ready";
        return { brokerId: a.id, lots, status };
      }),
    }))
    .sort((a, b) => a.entry.localeCompare(b.entry) || a.name.localeCompare(b.name));
  for (const group of linkedAccounts) assignLinked(strategies, group.filter((id) => accounts.some((a) => a.id === id)));

  return {
    portfolioId,
    name: portfolio.name,
    url: `https://algotest.in/portfolio/edit/${portfolioId}`,
    accounts,
    strategies,
    uncheckedCount: portfolio.strategies.length - checked.length,
    windowOpen: deployWindowOpen(),
    generatedAt: new Date().toISOString(),
    now: istMinute().slice(11),
  };
}

/**
 * Portfolio copies start without an execution config, and AlgoTest refuses to activate
 * them until "Edit Execution" has been saved. Saves the portfolio's lots and DTE (keeping
 * any per-leg settings already there); returns whether anything was written.
 */
async function ensureExecutionConfig(s: PortfolioStrategy): Promise<boolean> {
  const current = await getStrategyExecutionConfig(s._id);
  const sameDte = [...current.dte].sort().join(",") === [...s.dte].sort().join(",");
  if (current.execution_config_extra && current.execution_config_base.Multiplier === s.multiplier && sameDte) return false;

  await saveStrategyExecutionConfig(s._id, {
    execution_config_base: { ...current.execution_config_base, Multiplier: s.multiplier, TimeDelta: s.entry_time_delta },
    execution_config_extra: current.execution_config_extra ?? {
      ListOfLegExecutionConfig: Array.from({ length: s.num_original_legs }, () => DEFAULT_LEG_CONFIG),
    },
    is_weekdays: false,
    dte: s.dte,
    weekdays: NO_WEEKDAYS,
    view_config: { advanced_exec_config_modal: true },
  });
  return true;
}

const PORTFOLIO_ACTIVATION_STALE_MS = 90_000;
const g = globalThis as unknown as { __portfolioActivation?: boolean; __portfolioActivationSince?: number };

/** `strategyIds` limits the run to some of the portfolio's strategies (all checked ones when omitted). */
export async function activatePortfolio(
  portfolioId: string,
  brokerIds: string[],
  strategyIds?: string[],
  ratios: Record<string, number> = {},
): Promise<ActivationRun> {
  if (g.__portfolioActivation) {
    const since = g.__portfolioActivationSince ?? 0;
    const age = since ? Date.now() - since : 0;
    if (since && age < PORTFOLIO_ACTIVATION_STALE_MS) throw new Error("An activation is already running.");
    console.warn(`[activate] clearing stale portfolio-activation lock (held ${Math.round(age / 1000)}s)`);
  }
  g.__portfolioActivation = true;
  g.__portfolioActivationSince = Date.now();
  try {
    if (!deployWindowOpen()) throw new Error("AlgoTest only accepts activations between 08:00 and 15:40 IST.");

    const logins = await ensureBrokersLoggedIn(brokerIds, { force: true });
    const failedLogin = logins.filter((r) => !r.ok);
    if (failedLogin.length) {
      throw new Error(`Couldn't sign in on AlgoTest: ${failedLogin.map((r) => `${r.alias}: ${r.error}`).join("; ")}`);
    }

    // Recomputed here so anything activated since the preview is still skipped.
    const preview = await previewActivation(portfolioId, ratios);
    // Hedges are the only way a short entry gets margin. Check the hedge pair for this portfolio's index.
    const { assertHedgeStrategiesReady } = await import("@/lib/server/services/hedge-planner");
    const { portfolioTickers } = await import("@/lib/analytics/index-book");
    await assertHedgeStrategiesReady(portfolioTickers(preview.strategies));
    const selected = preview.accounts.filter((a) => brokerIds.includes(a.id));
    if (!selected.length) throw new Error("Select at least one account.");
    const loggedOut = selected.filter((a) => !a.loggedIn).map((a) => a.alias);
    if (loggedOut.length) throw new Error(`Log in to the broker in AlgoTest first: ${loggedOut.join(", ")}`);

    const rows = strategyIds ? preview.strategies.filter((r) => strategyIds.includes(r.strategyId)) : preview.strategies;
    if (!rows.length) throw new Error("None of the requested strategies are checked in this portfolio.");

    const portfolio = await getPortfolio(portfolioId);
    const byId = new Map<string, PortfolioStrategy>(portfolio.strategies.map((s) => [s._id, s]));
    const times = await executionTimes(
      Object.fromEntries(
        rows.map((row) => {
          const s = byId.get(row.strategyId)!;
          return [
            s._id,
            {
              ticker: s.underlying,
              reentry_restriction: s.reentry_restriction,
              strategy_type: s.strategy_type,
              entry_indicator: s.entry_indicator,
              exit_indicator: s.exit_indicator,
              entry_time_delta: s.entry_time_delta,
            },
          ];
        }),
      ),
    );

    // Manual Activate used to ignore the hedge credit reserve and could fill the whole plan.
    // Re-check live usage (fresh plan limit) and stop before eating into hedge slots.
    // Dynamic import avoids a circular init with auto-activation (which calls activatePortfolio).
    const { getSlotUsage } = await import("@/lib/server/services/auto-activation");
    const usage = await getSlotUsage({ fresh: true });
    let free = usage.free;
    if (usage.limit !== null) {
      console.info(
        `[portfolio-activation] slot budget: ${free} free for strategies ` +
          `(${usage.active}/${usage.limit} active, ${usage.hedgeReserveLeft}/${usage.hedgeReserve} kept for hedges)`,
      );
    }

    const results: ActivationResult[] = [];
    let heldForHedge = 0;
    for (const row of rows) {
      const s = byId.get(row.strategyId)!;
      const cells = row.cells.filter((c) => brokerIds.includes(c.brokerId));
      const brokers = Object.fromEntries(cells.filter((c) => c.status === "ready").map((c) => [c.brokerId, c.lots]));
      const skipped = cells.filter((c) => c.status !== "ready").map((c) => ({ brokerId: c.brokerId, status: c.status }));
      const base = { strategyId: s._id, name: s.name, brokers, skipped, configSaved: false };
      const t = times[s._id];
      const slotsNeeded = Object.keys(brokers).length;

      if (!slotsNeeded) {
        results.push({ ...base, ok: true, error: null });
        continue;
      }
      if (usage.limit !== null && slotsNeeded > free) {
        heldForHedge++;
        results.push({
          ...base,
          brokers: {},
          skipped: cells.map((c) => ({ brokerId: c.brokerId, status: c.status === "ready" ? ("held-for-hedge" as const) : c.status })),
          ok: true,
          error: null,
        });
        continue;
      }
      if (!t) {
        results.push({ ...base, ok: false, error: "AlgoTest returned no entry/exit time for this strategy" });
        continue;
      }
      try {
        base.configSaved = await ensureExecutionConfig(s);
      } catch (err) {
        results.push({ ...base, ok: false, error: `Saving the execution config failed: ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }
      try {
        await startExecution({
          strategies: {
            [s._id]: {
              entry_time: t.entry_datetime,
              exit_time: t.exit_datetime,
              reentry_time_restriction: t.reentry_restriction_time,
              is_shared: s.is_shared,
              name: s.name,
            },
          },
          execution_type: "live",
          brokers,
        });
        free -= slotsNeeded;
        results.push({ ...base, ok: true, error: null });
      } catch (err) {
        results.push({ ...base, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (heldForHedge) {
      console.warn(
        `[portfolio-activation] held ${heldForHedge} strateg(ies) to keep ${usage.hedgeReserve} AlgoTest credit(s) for hedge buys ` +
          `(${free} strategy slot(s) still free)`,
      );
    }

    const run: ActivationRun = {
      at: new Date().toISOString(),
      portfolioId,
      portfolioName: preview.name,
      accounts: selected.map((a) => ({ id: a.id, alias: a.alias, ratio: a.ratio })),
      results,
    };
    kvSet(RUNS_KEY, [run, ...activationRuns()].slice(0, MAX_RUNS));
    console.log(
      `[portfolio-activation] ${preview.name} on ${run.accounts.map((a) => a.alias).join(", ")}: ` +
        `${results.filter((r) => r.ok).length}/${results.length} ok`,
    );
    return run;
  } finally {
    g.__portfolioActivation = false;
    g.__portfolioActivationSince = undefined;
  }
}

export function activationRuns(): ActivationRun[] {
  return kvGet<ActivationRun[]>(RUNS_KEY) ?? [];
}
