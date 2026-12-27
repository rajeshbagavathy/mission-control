import "server-only";

import type { AlgoBroker, ExecutableStrategy, Execution, ExecutionLeg } from "@/lib/algotest/types";
import { hedgeStrategiesNotReady as hedgeChecksNotReady } from "@/lib/analytics/hedge-ready";
import { hedgeDte } from "@/lib/analytics/hedge-dte";
import { accountIndex, extraHedgeTicker, hedgeStrategyName as namedHedgeStrategy, hedgeStrategyNamesFor, strikeStep } from "@/lib/analytics/index-book";
import { filled, legSign } from "@/lib/analytics/positions";
import { addDays, istDate, istMinute, istToMs } from "@/lib/analytics/time";
import { getBrokers, getExecutionInfo, getLiveExecutions, getStrategyExecutionConfig, squareOffExecutions } from "@/lib/server/algotest/client";
import { kvGet, kvSet, loadMarginSnapshots } from "@/lib/server/db";
import { closeCandidates, planEarlyClose, type CloseCandidate, type EarlyCloseDecision, type EarlyClosePlan } from "@/lib/server/services/early-close";
import { accountFunds } from "@/lib/server/services/funds";
import { executionsBetween } from "@/lib/server/services/history";
import { latestReconciliation } from "@/lib/server/services/reconcile";
import { marginFor, openLegs, type OpenLeg } from "@/lib/server/services/margin";
import { activationRuns, defaultLotRatio } from "@/lib/server/services/portfolio-activation";
import { activateWithLots, findExecutableStrategy } from "@/lib/server/services/retry-execution";
import { getSettings, linkedGroupOf } from "@/lib/server/services/settings";

/**
 * Hedge planner. The regular strategies are all sells, so the day's first entry on each account
 * shows what one lot costs unhedged: the drop in free margin divided by its lots. From there the
 * schedule is walked forward, and up to 10 minutes before the first entry that won't fit, a batch of
 * far-OTM CE+PE buys (the "<TICKER> HEDGE EXPIRY / NON-EXPIRY" strategies) is activated on that
 * account. Each batch is one AlgoTest execution (credit).
 *
 * Hard rules (do not relax without an explicit product change):
 * 1. At most MAX_HEDGE_BATCHES (3) hedge buy strategies per account per day.
 * 2. Day's hedge-lot limit is split across those ≤3 batches (e.g. 50 → 20+15+15, 35 → 20+8+7).
 * 3. Global AlgoTest hedge credits ≤ hedgeReserve (default 9 = 3 accounts × 3).
 * 4. Place a batch only while the upcoming entry is short; stop when it fits — do not
 *    drain remaining lot capacity just to "use" strategies (that burns credits and
 *    starves portfolio activations).
 */

export type HedgeMode = "off" | "dry-run" | "live";

export const HEDGE_NAME = /\bhedge\b/i;
const BUFFER = 0.9; // of free margin, same as margin retries
const LEAD_MS = 10 * 60_000; // room for several batches (each waits for its fill) before the entry
const BEFORE_WINDOW_MS = 90_000; // free margin is read this close to a measured entry
const SETTLE_MS = 30_000; // after the measured entry's last leg is placed
const MEASURE_TIMEOUT_MS = 4 * 60_000;
const MIN_UNWIND_AGE_MS = 10 * 60_000; // a hedge is never squared off sooner than this after placing
const HEDGE_FILL_TIMEOUT_MS = 3 * 60_000;
const LAST_HEDGE_MINUTES = 15 * 60 + 10;
const SUGGEST_CLOSE_BEFORE_MS = 3 * 60_000; // still short this close to the entry, with hedges left: suggest closes too
const CLOSE_BEFORE_MS = 2 * 60_000; // auto early close: square off this long before the entry, once per entry
const MAX_ATTEMPTS = 2;
const MAX_EVENTS = 60;

const FIRST_BATCH = 20;
/** Max hedge buy strategies (AlgoTest credits) per account per day. */
export const MAX_HEDGE_BATCHES = 3;

/**
 * Muthu (XTS at 1x) is the hedge-lot baseline. Every other account gets the same baseline
 * times its lot ratio: 0.7x → 35, 0.5x → 25. Not scaled against each broker's own default ratio.
 */
export const BASE_HEDGE_LOTS_AT_1X = 50;

/** The ratio the account trades at today: its latest activation run today, else its Settings ratio. */
export function tradingLotRatio(b: AlgoBroker): number {
  const today = istDate();
  const run = activationRuns().find((r) => istDate(Date.parse(r.at)) === today && r.accounts.some((a) => a.id === b._id));
  return run?.accounts.find((a) => a.id === b._id)?.ratio ?? getSettings().lotRatios[b._id] ?? defaultLotRatio(b.broker);
}

/**
 * Hedge lots for today = Muthu's 1x baseline × this account's lot ratio.
 * Linked accounts are one account across brokers, so they share one limit.
 */
export function defaultHedgeLimit(b: AlgoBroker): number {
  const members = linkedGroupOf(b._id)?.length ?? 1;
  return Math.ceil((BASE_HEDGE_LOTS_AT_1X * tradingLotRatio(b)) / members - 1e-9);
}

/** Non-expiry margins are lower, so the same capital carries more lots - and more of them need a hedge. */
export const NON_EXPIRY_HEDGE_BOOST = 1.25;

/**
 * Whether the account trades an expiry today: any strategy today with a leg (or, before it enters,
 * a `_dteN_` name) expiring today. Null before anything is scheduled.
 */
export function tradesExpiryToday(brokerId: string, executions: Execution[]): boolean | null {
  const today = istDate();
  const mine = executions.filter((e) => e.broker === brokerId && e.creation_ts.slice(0, 10) === today && !HEDGE_NAME.test(e.name));
  if (!mine.length) return null;
  return mine.some((e) => hedgeDte({ ticker: e.ticker, name: e.name, expiryDates: e.legs.map((l) => l.expiry_date), today }) === 0);
}

/** Settings limit (else the default), 25% more on a day with no expiry traded. */
export function hedgeLimitFor(b: AlgoBroker, executions?: Execution[]): number {
  const base = getSettings().hedgeLimits[b._id] ?? defaultHedgeLimit(b);
  return executions && tradesExpiryToday(b._id, executions) === false ? Math.round(base * NON_EXPIRY_HEDGE_BOOST) : base;
}

/** Old stop: free margin didn't rise after buy hedges. Buys are cover for upcoming sells — ignore/clear. */
const STALE_NO_BENEFIT_STOP = /isn't giving hedge benefit|freed only/i;

/**
 * Whether margin-retry may shrink lot size on this account.
 * Lot cuts only after: hedge capacity exhausted (or hard-stopped / hedging off), AND
 * early-close for the short entry is done or skipped. Flat free-margin after buys is NOT a stop.
 */
export interface HedgeLotCutGate {
  used: number;
  limit: number;
  stopped: string | null;
  canPlaceMore: boolean;
  allowLotCut: boolean;
  reason: string;
  /** Entry the capacity plan is holding (if any). */
  entry: string | null;
  earlyClose: CapacityEarlyCloseStatus | null;
}

/** Early-close stage for the account's current short entry. */
export type CapacityEarlyCloseStatus =
  | "not-needed"
  | "pending"
  | "done"
  | "skipped-no-candidates"
  | "skipped-disabled";

/** One step in the proactive capacity ladder (Hedges journal). */
export interface CapacityLogEntry {
  at: string;
  entry: string;
  step: "forecast" | "hedge" | "early-close" | "fits" | "still-short";
  detail: string;
  forecastLots?: number;
  needed?: number;
  usable?: number;
  freeBefore?: number | null;
  freeAfter?: number | null;
  /** freeAfter − freeBefore when both known (margin released by the action). */
  released?: number | null;
  lots?: number;
  strategies?: string[];
}

/** Live plan for the first short upcoming entry on this account. */
export interface CapacityPlan {
  entry: string;
  forecastLots: number;
  needed: number;
  usable: number;
  hedgeExhausted: boolean;
  earlyClose: CapacityEarlyCloseStatus;
  earlyCloseWhy?: string | null; // why the picked strategies were closed, including the day's capture bar
  fits: boolean;
  updatedAt: string;
}

const GATE_TTL_MS = 10_000;
let gateCache: { at: number; byBroker: Map<string, HedgeLotCutGate> } | null = null;
let gateInflight: Promise<Map<string, HedgeLotCutGate>> | null = null;

function gateFromParts(
  used: number,
  limit: number,
  stopped: string | null,
  plan: CapacityPlan | null | undefined,
  activations = 0,
): HedgeLotCutGate {
  const entry = plan?.entry ?? null;
  const earlyClose = plan?.earlyClose ?? null;
  if (stopped) {
    return {
      used,
      limit,
      stopped,
      canPlaceMore: false,
      allowLotCut: true,
      reason: `hedges stopped (${stopped})`,
      entry,
      earlyClose,
    };
  }
  const strategiesLeft = Math.max(0, MAX_HEDGE_BATCHES - activations);
  if (used < limit && strategiesLeft > 0) {
    return {
      used,
      limit,
      stopped: null,
      canPlaceMore: true,
      allowLotCut: false,
      reason: `hedge lots still available (${used}/${limit}, ${activations}/${MAX_HEDGE_BATCHES} strategies)`,
      entry,
      earlyClose,
    };
  }
  const exhausted =
    strategiesLeft <= 0
      ? `hedge strategy cap reached (${activations}/${MAX_HEDGE_BATCHES}; ${used}/${limit} lots)`
      : `hedge lot limit reached (${used}/${limit})`;
  // Hedge capacity exhausted — wait for early-close before allowing lot cuts.
  if (earlyClose === "pending") {
    return {
      used,
      limit,
      stopped: null,
      canPlaceMore: false,
      allowLotCut: false,
      reason: `${exhausted}; early close still pending${entry ? ` for ${entry}` : ""}`,
      entry,
      earlyClose,
    };
  }
  return {
    used,
    limit,
    stopped: null,
    canPlaceMore: false,
    allowLotCut: true,
    reason:
      earlyClose === "done"
        ? `${exhausted}; early close done${entry ? ` for ${entry}` : ""}`
        : earlyClose === "skipped-no-candidates"
          ? `${exhausted}; no early-close candidates`
          : earlyClose === "skipped-disabled"
            ? `${exhausted}; auto early close off`
            : exhausted,
    entry,
    earlyClose,
  };
}

async function buildLotCutGates(ctx?: { brokers?: AlgoBroker[]; executions?: Execution[] }): Promise<Map<string, HedgeLotCutGate>> {
  const mode = getSettings().hedgeMode;
  const out = new Map<string, HedgeLotCutGate>();
  if (mode !== "live") {
    return out;
  }
  const date = istDate();
  const store = loadHedgeStore(date);
  const [brokers, executions] = await Promise.all([
    ctx?.brokers ? Promise.resolve(ctx.brokers) : getBrokers(),
    ctx?.executions ? Promise.resolve(ctx.executions) : getLiveExecutions(),
  ]);
  const today = executions.filter((e) => e.creation_ts.slice(0, 10) === date);
  const lotsCache = { ...store.lots };
  for (const b of brokers.filter((x) => x.configured)) {
    const acc: HedgeAccount = store.accounts[b._id] ?? {
      brokerId: b._id,
      alias: b.alias,
      batches: [],
      unhedged: null,
      hedged: null,
      placed: [],
      stopped: null,
      events: [],
    };
    // Stale "₹0 freed" stops must not open the lot-cut gate — spare buys still count as capacity.
    const stopped = acc.stopped && !STALE_NO_BENEFIT_STOP.test(acc.stopped) ? acc.stopped : null;
    const limit = hedgeLimitFor(b, today);
    const { used, activations } = await planBatches(acc, limit, "live", today, lotsCache);
    const budget = canPlaceHedgeStrategy(acc, "live", today, store);
    // Treat global credit budget exhaustion like the account strategy cap for lot-cut gating.
    const gate = gateFromParts(
      used,
      limit,
      stopped,
      acc.capacityPlan,
      budget.ok ? activations : MAX_HEDGE_BATCHES,
    );
    out.set(b._id, budget.ok ? gate : { ...gate, reason: budget.detail });
  }
  return out;
}

const unknownGate = (): HedgeLotCutGate => ({
  used: 0,
  limit: 0,
  stopped: null,
  canPlaceMore: false,
  allowLotCut: true,
  reason: "unknown broker",
  entry: null,
  earlyClose: null,
});

/** Snapshot lot-cut gates for every configured account (one AlgoTest fetch). */
export async function hedgeLotCutGatesAll(ctx?: {
  brokers?: AlgoBroker[];
  executions?: Execution[];
}): Promise<Map<string, HedgeLotCutGate>> {
  const mode = getSettings().hedgeMode;
  if (mode !== "live") return new Map();
  const now = Date.now();
  if (!ctx && gateCache && now - gateCache.at < GATE_TTL_MS) return gateCache.byBroker;
  if (!ctx && gateInflight) return gateInflight;
  const run = buildLotCutGates(ctx).then((byBroker) => {
    gateCache = { at: Date.now(), byBroker };
    return byBroker;
  });
  if (!ctx) {
    gateInflight = run.finally(() => {
      gateInflight = null;
    });
    return gateInflight;
  }
  return run;
}

/**
 * Lot-cut gate for one account. Cached ~10s and single-flighted so margin scans
 * don't re-hit AlgoTest once per incident (that was wedging the UI).
 */
export async function hedgeLotCutGate(
  brokerId: string,
  ctx?: { brokers?: AlgoBroker[]; executions?: Execution[] },
): Promise<HedgeLotCutGate> {
  const mode = getSettings().hedgeMode;
  if (mode !== "live") {
    return {
      used: 0,
      limit: 0,
      stopped: null,
      canPlaceMore: false,
      allowLotCut: true,
      reason: mode === "off" ? "hedge mode is off" : "hedge mode is dry-run (no live hedge buys)",
      entry: null,
      earlyClose: null,
    };
  }
  const byBroker = await hedgeLotCutGatesAll(ctx);
  return byBroker.get(brokerId) ?? unknownGate();
}

/**
 * Splits the remaining hedge-lot budget into at most `maxBatches` AlgoTest activations (credits).
 * First activation of the day prefers FIRST_BATCH (20); the rest of the limit is split evenly
 * across the remaining strategy slots — never more than MAX_HEDGE_BATCHES total per account.
 * e.g. 50 → 20+15+15, 40 → 20+10+10, 56 → 20+18+18 (not 20+12+12+12).
 */
export function splitHedgeLots(lots: number, first: boolean, maxBatches = MAX_HEDGE_BATCHES): number[] {
  let left = Math.max(0, lots);
  let slots = Math.max(0, Math.floor(maxBatches));
  if (!left || !slots) return [];
  const out: number[] = [];
  if (first) {
    const size = slots === 1 ? left : Math.min(FIRST_BATCH, left);
    out.push(size);
    left -= size;
    slots -= 1;
  }
  for (let n = slots; n > 0 && left > 0; n--) {
    const chunk = Math.ceil(left / n);
    out.push(chunk);
    left -= chunk;
  }
  return out;
}

export const hedgeStrategyName = namedHedgeStrategy;

export interface Measurement {
  kind: "unhedged" | "hedged";
  /**
   * "used": the broker's used margin over every sell lot still open ("calculator": AlgoTest's
   * margin calculator on those legs, when the broker doesn't report used margin). "since-open": free margin
   * before the day's first entry vs now, over the same lots. "entry": free before/after one entry.
   */
  method?: "entry" | "since-open" | "used" | "calculator";
  realized?: number; // booked P&L added back for "since-open"
  executionIds: string[];
  strategies: string[];
  entry: string; // "HH:mm"
  lots: number;
  freeBefore: number | null; // null for "used"
  beforeAt: string | null; // ISO
  freeAfter: number | null;
  afterAt: string | null;
  used?: number | null;
  perLot: number | null;
  previous?: Measurement | null; // the last completed "hedged" figure, in force while the next entry is measured
}

interface Funds {
  available: number;
  used: number | null;
}

export interface HedgeBatch {
  index: number;
  lots: number;
  strategy: string;
  strategyId: string | null;
  forEntry: string; // "HH:mm" of the entry it was placed ahead of
  forStrategies: string[];
  needed: number; // margin those entries needed
  freeBefore: number;
  mode: "dry-run" | "live";
  at: string; // ISO, first attempt
  attempts: number;
  ok: boolean | null; // null while waiting for the hedge legs to fill
  error: string | null;
  executionId: string | null;
  freeAfter: number | null;
  freed: number | null;
  /** Open sell lots when this batch was activated — used to detect SL/exits before unwinding. */
  openSellLotsAtPlace?: number;
  /** Set when we squared this hedge off because the book became solvent again. */
  unwoundAt?: string | null;
}

/** Hedged margin per lot from AlgoTest's calculator: unhedged × (sells + CE/PE buys) / (sells alone). */
export interface HedgedEstimate {
  perLot: number | null;
  ratio: number | null;
  ce: number | null;
  pe: number | null;
  basis: string;
  error: string | null;
}

/** Hedged margin per lot from what the first batch freed: unhedged - (freed + premium) / sell lots it paired with. */
export interface HedgedFromBatch {
  perLot: number;
  batch: number;
  pairedLots: number;
}

export interface HedgeAccount {
  brokerId: string;
  alias: string;
  limit?: number;
  batches: number[];
  opening?: { free: number; at: string } | null; // free margin just before the day's first entry
  unhedged: Measurement | null;
  hedged: Measurement | null;
  hedgedFromBatch?: HedgedFromBatch | null;
  hedgedEstimate?: HedgedEstimate | null;
  placed: HedgeBatch[];
  stopped: string | null;
  earlyClose?: EarlyClosePlan | null; // the latest suggestion logged, one per entry
  earlyCloseArmed?: string | null; // "HH:mm" entry seen short on the last pass in the close window; closes on the next short pass
  earlyCloseLog?: EarlyCloseDecision[]; // every early-close decision today, oldest first
  /** "HH:mm" entry seen short on the last pass; place hedge only on the next short pass (flicker/SL race). */
  hedgeArmed?: string | null;
  /** Signature of hedges seen safe to unwind on the last pass; unwinds only when the next pass agrees. */
  unwindArmed?: string | null;
  /** Last "keeping hedge" reason logged, so the 20s tick doesn't repeat it. */
  unwindHold?: string | null;
  /** Set once an entry was rejected for margin today: hedges stay on for the rest of the day. */
  noUnwind?: string | null;
  /** Proactive ladder for the current/last short entry. */
  capacityPlan?: CapacityPlan | null;
  /** Structured journal of forecast → hedge → early-close → outcome (Hedges UI). */
  capacityLog?: CapacityLogEntry[];
  events: { at: string; text: string }[];
}

interface HedgeStore {
  date: string;
  accounts: Record<string, HedgeAccount>;
  lots: Record<string, number>; // execution id -> lot multiplier
}

const storeKey = (date: string) => `hedge_plan:${date}`;

export function loadHedgeStore(date = istDate()): HedgeStore {
  return kvGet<HedgeStore>(storeKey(date)) ?? { date, accounts: {}, lots: {} };
}

const MAX_CAPACITY_LOG = 80;

function appendCapacityLog(acc: HedgeAccount, entry: Omit<CapacityLogEntry, "at"> & { at?: string }) {
  const row: CapacityLogEntry = { at: entry.at ?? new Date().toISOString(), ...entry };
  acc.capacityLog = [...(acc.capacityLog ?? []), row].slice(-MAX_CAPACITY_LOG);
}

function setCapacityPlan(acc: HedgeAccount, patch: Partial<CapacityPlan> & Pick<CapacityPlan, "entry">) {
  const prev = acc.capacityPlan?.entry === patch.entry ? acc.capacityPlan : null;
  acc.capacityPlan = {
    entry: patch.entry,
    forecastLots: patch.forecastLots ?? prev?.forecastLots ?? 0,
    needed: patch.needed ?? prev?.needed ?? 0,
    usable: patch.usable ?? prev?.usable ?? 0,
    hedgeExhausted: patch.hedgeExhausted ?? prev?.hedgeExhausted ?? false,
    earlyClose: patch.earlyClose ?? prev?.earlyClose ?? "pending",
    earlyCloseWhy: patch.earlyCloseWhy !== undefined ? patch.earlyCloseWhy : (prev?.earlyCloseWhy ?? null),
    fits: patch.fits ?? prev?.fits ?? false,
    updatedAt: new Date().toISOString(),
  };
}

function earlyClosePlan(
  brokerId: string,
  slots: Slot[],
  executions: Execution[],
  entryMs: number,
  needed: number,
  usable: number,
  oneLot: number,
): EarlyClosePlan {
  const expiryDay = tradesExpiryToday(brokerId, executions);
  const open = slots.filter((s) => s.open).map((s) => ({ id: s.id, name: s.name, lots: s.lots, exitMs: s.exitMs }));
  return planEarlyClose(entryMs, needed, usable, oneLot, closeCandidates(open, executions, entryMs, oneLot, expiryDay), expiryDay);
}

export interface Slot {
  id: string;
  name: string;
  ticker: string;
  entryMs: number;
  exitMs: number;
  createdMs: number;
  lots: number;
  state: "pending" | "entered" | "failed";
  open: boolean; // entered and still holding (or waiting to place) legs
  legsWaiting: boolean; // entered, but some legs haven't been placed yet (e.g. a delayed leg)
  lastLegMs: number | null;
}

function slotState(e: Execution): Slot["state"] {
  if (e.status === "StrategyStatus.Error") return "failed";
  if (e.legs.length) return e.legs.some((l) => filled(l.entry_trade) || l.status !== 2) ? "entered" : "failed";
  return e.status === "StrategyStatus.Live" ? "pending" : "failed";
}

function lastLegMs(e: Execution): number | null {
  const ts = e.legs.flatMap((l) => (filled(l.entry_trade) ? [istToMs(l.entry_trade.traded_timestamp)] : []));
  return ts.length ? Math.max(...ts) : e.legs.length ? istToMs(e.entry_time) : null;
}

async function lotsOf(e: Execution, cache: Record<string, number>): Promise<number> {
  if (cache[e._id]) return cache[e._id];
  const leg = e.legs[0];
  let lots = leg && leg.lot_size ? Math.round(leg.quantity / leg.lot_size) : 0;
  if (!lots) lots = (await getExecutionInfo(e._id).catch(() => null))?.config?.ExecutionConfig?.LotMultiplier ?? 0;
  if (lots) cache[e._id] = lots;
  return lots;
}

/** Today's regular (non-hedge) executions on one account, oldest entry first. */
async function slotsFor(brokerId: string, executions: Execution[], cache: Record<string, number>): Promise<Slot[]> {
  const mine = executions.filter((e) => e.broker === brokerId && !HEDGE_NAME.test(e.name));
  const slots: Slot[] = [];
  for (const e of mine) {
    const state = slotState(e);
    slots.push({
      id: e._id,
      name: e.name,
      ticker: e.ticker,
      entryMs: istToMs(e.entry_time),
      exitMs: istToMs(e.exit_time),
      createdMs: istToMs(e.creation_ts),
      lots: await lotsOf(e, cache),
      state,
      open: state === "entered" && e.legs.some((l) => l.status !== 2),
      legsWaiting: state === "entered" && e.legs.some((l) => l.status === 0 && !filled(l.entry_trade)),
      lastLegMs: lastLegMs(e),
    });
  }
  return slots.sort((a, b) => a.entryMs - b.entryMs);
}

const hhmm = (ms: number) => istMinute(ms).slice(11);

function dteOf(slot: Slot, executions: Execution[]): number | null {
  const today = istDate();
  const expiryDates = executions
    .filter((e) => e.ticker === slot.ticker && !HEDGE_NAME.test(e.name))
    .flatMap((e) => e.legs.map((l) => l.expiry_date));
  return hedgeDte({ ticker: slot.ticker, name: slot.name, expiryDates, today });
}

function log(acc: HedgeAccount, text: string, level: "info" | "warn" = "info") {
  acc.events = [{ at: new Date().toISOString(), text }, ...acc.events].slice(0, MAX_EVENTS);
  console[level](`[hedge] ${acc.alias}: ${text}`);
}

const rupees = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

/** Batches that count for the current mode (dry-run batches are ignored once live, and vice versa). */
function activeBatches(acc: HedgeAccount, mode: HedgeMode): HedgeBatch[] {
  // A batch we squared off no longer holds a strategy slot or hedge lots, so it can be re-placed.
  return acc.placed.filter((p) => p.mode === mode && p.ok !== false && !p.unwoundAt);
}

/** Hedge lots not yet paired with an open sell lot. */
function spareCover(acc: HedgeAccount, mode: HedgeMode, slots: Slot[]): number {
  // A hedge we squared off no longer covers anything; counting it made the planner think an entry "fit"
  // right after an unwind and skip the re-hedge.
  const hedgeLots = activeBatches(acc, mode)
    .filter((p) => !p.unwoundAt)
    .reduce((s, p) => s + p.lots, 0);
  const openSells = slots.filter((s) => s.open).reduce((s, x) => s + x.lots, 0);
  return Math.max(0, hedgeLots - openSells);
}

/** A hedge strategy that has fully exited (every leg entered and exited) has released its AlgoTest credit. */
function hedgeExited(e: Execution): boolean {
  return e.legs.length > 0 && e.legs.every((l) => filled(l.entry_trade) && filled(l.exit_trade));
}

/**
 * Hedge strategies holding a credit right now: not failed, not fully exited, not squared off by us.
 * AlgoTest frees a credit when a strategy exits, so exited/unwound hedges don't count against the caps.
 */
function liveHedgeExecutions(acc: HedgeAccount, executions: Execution[]): Execution[] {
  const unwound = new Set(acc.placed.filter((p) => p.unwoundAt && p.executionId).map((p) => p.executionId));
  return executions.filter(
    (e) => e.broker === acc.brokerId && HEDGE_NAME.test(e.name) && slotState(e) !== "failed" && !hedgeExited(e) && !unwound.has(e._id),
  );
}

/**
 * Hedge lots activated on the account today: every hedge execution AlgoTest lists (ours, by hand, or one
 * that filled after we gave up on it) plus our batches it doesn't list yet. Dry runs count only their own plan.
 */
async function hedgeLotsOn(acc: HedgeAccount, mode: HedgeMode, executions: Execution[], cache: Record<string, number>): Promise<number> {
  const ours = activeBatches(acc, mode);
  if (mode !== "live") return ours.reduce((s, p) => s + p.lots, 0);
  const hedges = liveHedgeExecutions(acc, executions);
  const listed = new Set(hedges.map((e) => e._id));
  let lots = ours.filter((p) => !p.executionId || !listed.has(p.executionId)).reduce((s, p) => s + p.lots, 0);
  for (const e of hedges) lots += await lotsOf(e, cache);
  return lots;
}

/**
 * How many hedge buy strategies count toward the per-account cap today.
 * Always at least our own non-failed batches — AlgoTest's live list can lag and under-count,
 * which previously let Indra get a 4th activation after the morning pair.
 */
function hedgeActivationCount(acc: HedgeAccount, mode: HedgeMode, executions: Execution[]): number {
  const ours = activeBatches(acc, mode);
  if (mode !== "live") return ours.length;
  const hedges = liveHedgeExecutions(acc, executions);
  const listed = new Set(hedges.map((e) => e._id));
  const pendingOurs = ours.filter((p) => !p.executionId || !listed.has(p.executionId)).length;
  return Math.max(ours.length, hedges.length + pendingOurs);
}

/** Hard stop: this account already has MAX_HEDGE_BATCHES buy strategies today. */
function atStrategyCap(acc: HedgeAccount, mode: HedgeMode, executions: Execution[]): boolean {
  return hedgeActivationCount(acc, mode, executions) >= MAX_HEDGE_BATCHES;
}

/** Same default as auto-activation; read from KV to avoid a circular import. */
function hedgeReserveSetting(): number {
  const raw = kvGet<{ hedgeReserve?: number; config?: { hedgeReserve?: number } }>("auto_activation");
  const n = raw?.hedgeReserve ?? raw?.config?.hedgeReserve ?? 9;
  return Math.max(0, Math.floor(n));
}

/** Hedge activations today across all accounts (AlgoTest list + our in-flight batches not listed yet). */
function hedgesTodayCount(executions: Execution[], store: HedgeStore): number {
  const today = istDate();
  // Credits in use right now: hedge strategies we squared off or that have exited are already released.
  const unwound = new Set(
    Object.values(store.accounts).flatMap((a) => a.placed.filter((p) => p.unwoundAt && p.executionId).map((p) => p.executionId)),
  );
  const todays = executions.filter((e) => HEDGE_NAME.test(e.name) && e.creation_ts.slice(0, 10) === today);
  const known = new Set(todays.map((e) => e._id)); // everything AlgoTest lists, live or exited
  let n = todays.filter((e) => slotState(e) !== "failed" && !hedgeExited(e) && !unwound.has(e._id)).length;
  for (const acc of Object.values(store.accounts)) {
    for (const p of acc.placed) {
      if (p.mode !== "live" || p.ok === false || p.unwoundAt) continue;
      // Only batches AlgoTest doesn't list yet (just activated) still need counting by hand.
      if (!p.executionId || !known.has(p.executionId)) n += 1;
    }
  }
  return n;
}

/**
 * Whether we may open one more hedge buy strategy right now.
 * Enforces per-account 3 and the global hedgeReserve credit budget.
 */
function canPlaceHedgeStrategy(
  acc: HedgeAccount,
  mode: HedgeMode,
  executions: Execution[],
  store: HedgeStore,
): { ok: true } | { ok: false; detail: string } {
  const activations = hedgeActivationCount(acc, mode, executions);
  if (activations >= MAX_HEDGE_BATCHES) {
    return { ok: false, detail: `account strategy cap ${activations}/${MAX_HEDGE_BATCHES}` };
  }
  const reserve = hedgeReserveSetting();
  const today = hedgesTodayCount(executions, store);
  if (today >= reserve) {
    return { ok: false, detail: `global hedge credit budget ${today}/${reserve}` };
  }
  return { ok: true };
}

/** Batch sizes for the day: those already placed, then what's left under the lot + strategy caps. */
async function planBatches(acc: HedgeAccount, limit: number, mode: HedgeMode, executions: Execution[], cache: Record<string, number>) {
  const placed = activeBatches(acc, mode).map((p) => p.lots);
  const used = await hedgeLotsOn(acc, mode, executions, cache);
  const activations = hedgeActivationCount(acc, mode, executions);
  const strategyLeft = Math.max(0, MAX_HEDGE_BATCHES - activations);
  acc.limit = limit;
  // Prefer FIRST_BATCH only on the account's first hedge of the day.
  const first = activations === 0 && used === 0;
  acc.batches = [...placed, ...splitHedgeLots(limit - used, first, strategyLeft)];
  return { used, left: Math.max(0, limit - used), activations, strategyLeft };
}

/** Margin `lots` new sell lots need, pairing as many as possible with spare hedge lots. */
export function marginNeeded(lots: number, cover: number, unhedged: number, hedged: number | null): number {
  const paired = Math.min(lots, cover);
  return paired * (hedged ?? unhedged) + (lots - paired) * unhedged;
}

/**
 * Free margin before and after one entry (all strategies entering in the same minute), with
 * nothing else entering, being retried or hedged in between. Returns true while one is open.
 */
async function advanceMeasurement(
  acc: HedgeAccount,
  key: "unhedged" | "hedged",
  slots: Slot[],
  free: () => Promise<number | null>,
  now: number,
): Promise<boolean> {
  const m = acc[key];
  // Unhedged is measured once; hedged again at every entry, since the per-lot cost drifts through the day.
  if (m?.perLot && key === "unhedged") return false;

  if (!m || m.perLot) {
    const next = slots.find((s) => s.state === "pending" && s.entryMs > now);
    if (!next || next.entryMs - now > BEFORE_WINDOW_MS || m?.entry === hhmm(next.entryMs)) return false;
    const group = slots.filter((s) => s.state === "pending" && hhmm(s.entryMs) === hhmm(next.entryMs));
    const f = await free();
    if (f === null) return false;
    acc[key] = {
      previous: m ? { ...m, previous: null } : null,
      kind: key,
      method: "entry",
      executionIds: group.map((s) => s.id),
      strategies: group.map((s) => s.name),
      entry: hhmm(next.entryMs),
      lots: 0,
      freeBefore: f,
      beforeAt: new Date().toISOString(),
      freeAfter: null,
      afterAt: null,
      perLot: null,
    };
    return true;
  }
  const freeBefore = m.freeBefore;
  if (freeBefore === null || m.beforeAt === null) {
    acc[key] = null;
    return false;
  }

  const startedMs = Date.parse(m.beforeAt);
  // A margin retry re-activates a rejected strategy as a new execution; its lots belong to this entry.
  const isRetry = (s: Slot) => s.createdMs > startedMs && m.strategies.includes(s.name);
  const group = slots.filter((s) => m.executionIds.includes(s.id) || isRetry(s));
  const entryMs = Math.min(...group.map((s) => s.entryMs));
  const settled = group.every((s) => s.state !== "pending") && now >= Math.max(entryMs, ...group.map((s) => s.lastLegMs ?? 0)) + SETTLE_MS;
  if (!settled && now < entryMs + MEASURE_TIMEOUT_MS) return true;

  const discard = (why: string) => {
    log(acc, `${key} margin not measured at ${m.entry}: ${why} - trying the next entry`);
    acc[key] = m.previous ?? null;
    return false;
  };
  const intruder = slots.find(
    (s) =>
      !group.includes(s) && ((s.entryMs > startedMs && s.entryMs <= now && s.state === "entered") || s.createdMs > startedMs),
  );
  if (intruder) return discard(`${intruder.name} entered in the same window`);
  if (acc.placed.some((p) => Date.parse(p.at) > startedMs)) return discard("a hedge was placed in the same window");
  // A strategy squared off on a margin rejection counts as entered but holds nothing.
  const lots = group.filter((s) => s.open).reduce((sum, s) => sum + s.lots, 0);
  if (!lots) return discard("every strategy in it was rejected");
  // Half-entered straddles hold half the margin; a per-lot figure from them underprices every later entry.
  const halfIn = group.find((s) => s.open && s.legsWaiting);
  if (halfIn) return discard(`${halfIn.name} still has legs waiting to enter`);
  const f = await free();
  if (f === null) return discard("free margin unavailable");
  const perLot = (freeBefore - f) / lots;
  if (perLot <= 0) return discard(`free margin didn't drop (${rupees(freeBefore)} → ${rupees(f)})`);
  Object.assign(m, { lots, freeAfter: f, afterAt: new Date().toISOString(), perLot, previous: null });
  log(acc, `${key} margin ${rupees(perLot)}/lot, from ${lots} lots entering at ${m.entry} (free ${rupees(freeBefore)} → ${rupees(f)})`);
  return false;
}

const SNAPSHOT_LOOKBACK_MS = 4 * 3600_000;

/** Free margin just before `firstEntryMs`: the planner's own reading, else the overview's per-minute snapshots. */
function openingFree(acc: HedgeAccount, firstEntryMs: number): { free: number; at: string } | null {
  if (acc.opening && Date.parse(acc.opening.at) <= firstEntryMs) return acc.opening;
  // Snapshot rows are UTC minutes holding the minute's last reading.
  const startMs = (ts: string) => Date.parse(`${ts}:00Z`);
  const before = loadMarginSnapshots(new Date(firstEntryMs - SNAPSHOT_LOOKBACK_MS).toISOString().slice(0, 16)).filter(
    (r) => r.broker_id === acc.brokerId && r.available !== null && startMs(r.ts) + 60_000 <= firstEntryMs + 1_000,
  );
  const last = before.at(-1);
  return last ? { free: last.available!, at: new Date(startMs(last.ts)).toISOString() } : null;
}

function bookedToday(executions: Execution[], brokerId: string): number {
  return executions
    .filter((e) => e.broker === brokerId && !HEDGE_NAME.test(e.name))
    .flatMap((e) => e.legs)
    .filter((l) => filled(l.entry_trade) && filled(l.exit_trade))
    .reduce((s, l) => s + legSign(l) * (l.exit_trade!.price - l.entry_trade!.price) * l.exit_trade!.quantity, 0);
}

/** Whether the account still holds legs carried over from an earlier day (their margin isn't today's strategies'). */
function hasCarryover(brokerId: string): boolean {
  return latestReconciliation().some((r) => r.brokerId === brokerId && (r.carryovers?.length ?? 0) > 0);
}

/**
 * Unhedged margin per lot without waiting for an entry, refreshed every pass until a hedge is on:
 * the broker's used margin / sell lots still open. While legs carried over from an earlier day
 * are open (their margin would be counted too), it falls back to (free before the first entry -
 * free now + P&L booked since) / open sell lots - which a carry-over closed later in the day
 * would throw off, hence not the default.
 */
async function measureSinceOpen(acc: HedgeAccount, slots: Slot[], executions: Execution[], funds: () => Promise<Funds | null>): Promise<boolean> {
  const open = slots.filter((s) => s.open);
  const lots = open.reduce((sum, s) => sum + s.lots, 0);
  const entered = slots.filter((s) => s.state === "entered");
  if (!lots || !entered.length) return false;
  const fs = await funds();
  if (!fs) return false;
  const f = fs.available;
  const realized = bookedToday(executions, acc.brokerId);
  const carryover = hasCarryover(acc.brokerId);
  // Without the broker's own figure (AlgoTest's broker query only reports free margin), AlgoTest's calculator on the open legs.
  const calculated =
    carryover || (fs.used !== null && fs.used > 0)
      ? null
      : (await marginFor(openLegs(executions.filter((e) => e.broker === acc.brokerId && !HEDGE_NAME.test(e.name))))).total;
  const used = carryover ? null : fs.used !== null && fs.used > 0 ? fs.used : calculated;
  const method = used === null ? "since-open" : calculated === null ? "used" : "calculator";
  const opening = used === null ? openingFree(acc, Math.min(...entered.map((s) => s.entryMs))) : null;
  if (used === null && !opening) return false;
  const perLot = used !== null ? used / lots : (opening!.free - f + realized) / lots;
  if (perLot <= 0) return false;

  const previous = acc.unhedged?.perLot;
  const switched = acc.unhedged?.method !== method;
  acc.unhedged = {
    kind: "unhedged",
    method,
    realized,
    executionIds: open.map((s) => s.id),
    strategies: open.map((s) => s.name),
    entry: `${hhmm(open[0].entryMs)}–${hhmm(open.at(-1)!.entryMs)}`,
    lots,
    freeBefore: opening?.free ?? null,
    beforeAt: opening?.at ?? null,
    freeAfter: f,
    afterAt: new Date().toISOString(),
    used,
    perLot,
  };
  if (acc.hedgedEstimate?.ratio) acc.hedgedEstimate.perLot = perLot * acc.hedgedEstimate.ratio;
  if (switched || !previous || Math.abs(perLot - previous) / previous > 0.05) {
    log(
      acc,
      used !== null
        ? `unhedged margin ${rupees(perLot)}/lot: ${method === "used" ? "broker" : "AlgoTest calculator"} used margin ${rupees(used)} over ${lots} open sell lots`
        : `unhedged margin ${rupees(perLot)}/lot: free ${rupees(opening!.free)} at ${hhmm(Date.parse(opening!.at))} → ${rupees(f)} now` +
            `${realized ? `, ${rupees(realized)} booked` : ""}, over ${lots} open sell lots (carried-over legs open, so not from used margin)`,
    );
  }
  return true;
}

const strategyCache = new Map<string, { at: number; value: Promise<ExecutableStrategy> }>();
function hedgeStrategy(name: string): Promise<ExecutableStrategy> {
  const hit = strategyCache.get(name);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value;
  const value = findExecutableStrategy(name);
  value.catch(() => strategyCache.delete(name));
  strategyCache.set(name, { at: Date.now(), value });
  return value;
}

/** Live hedged figures first; the calculator estimate only fills in for display. */
export function hedgedPerLot(acc: HedgeAccount, includeEstimate: boolean): number | null {
  return measuredEntryCost(acc) ?? acc.hedgedFromBatch?.perLot ?? (includeEstimate ? (acc.hedgedEstimate?.perLot ?? null) : null);
}

/** What a lot actually took at the latest measured entry. */
function measuredEntryCost(acc: HedgeAccount): number | null {
  return acc.hedged?.perLot ?? acc.hedged?.previous?.perLot ?? null;
}

/**
 * Unhedged margin per lot for planning: never below what a hedged lot actually took at the latest entry,
 * since the opening figure (often AlgoTest's calculator) runs low as expiry-day margins climb.
 */
export function plannedUnhedged(acc: HedgeAccount): number | null {
  const u = acc.unhedged?.perLot;
  return u ? Math.max(u, measuredEntryCost(acc) ?? 0) : null;
}

const ASSUMED_OFFSETS = { ce: 1.03, pe: 0.93 };
const historyOffsets = new Map<string, Promise<Execution[]>>();

/** CE/PE strikes of the most recent filled hedge on this underlying and kind of day, as a fraction of spot. */
async function recentHedgeOffsets(ticker: string, expiryDay: boolean, today: Execution[]): Promise<{ ce: number; pe: number; basis: string }> {
  const date = istDate();
  if (!historyOffsets.has(date)) {
    historyOffsets.set(
      date,
      executionsBetween(addDays(date, -7), addDays(date, -1)).then((r) => r.executions).catch(() => []),
    );
  }
  const past = await historyOffsets.get(date)!;
  const candidates = [...today, ...past]
    .filter((e) => HEDGE_NAME.test(e.name) && e.ticker === ticker)
    .filter((e) => e.legs.some((l) => (l.expiry_date.slice(0, 10) === e.creation_ts.slice(0, 10)) === expiryDay))
    .sort((a, b) => b.creation_ts.localeCompare(a.creation_ts));
  for (const e of candidates) {
    const ce = e.legs.find((l) => l.option === "CE" && filled(l.entry_trade));
    const pe = e.legs.find((l) => l.option === "PE" && filled(l.entry_trade));
    const spot = ce?.entry_trade?.underlying_at_trade || pe?.entry_trade?.underlying_at_trade;
    if (ce && pe && spot) {
      return { ce: ce.strike / spot, pe: pe.strike / spot, basis: `strikes of the ${e.creation_ts.slice(0, 10)} hedge (${e.name})` };
    }
  }
  return { ...ASSUMED_OFFSETS, basis: "no earlier hedge on this underlying - assumed CE 3% and PE 7% out of the money" };
}

async function estimateHedged(acc: HedgeAccount, today: Execution[]): Promise<HedgedEstimate> {
  const m = acc.unhedged!;
  const empty = { perLot: null, ratio: null, ce: null, pe: null };
  const exec = today.find((e) => m.executionIds.includes(e._id) && e.legs.some((l) => legSign(l) === -1 && filled(l.entry_trade)));
  if (!exec) return { ...empty, basis: "", error: "no filled sell legs in the measured entry" };
  const sells = [...new Map(exec.legs.filter((l) => legSign(l) === -1).map((l) => [l.symbol, l])).values()];
  const spot = sells.map((l) => l.entry_trade?.underlying_at_trade).find((x) => !!x);
  if (!spot) return { ...empty, basis: "", error: "no spot price on the measured entry's fills" };

  const expiryDay = sells[0].expiry_date.slice(0, 10) === istDate();
  const offsets = await recentHedgeOffsets(exec.ticker, expiryDay, today);
  const step = strikeStep(exec.ticker);
  const strikeAt = (f: number) => Math.round((spot * f) / step) * step;
  const oneLot = (l: ExecutionLeg): OpenLeg => ({ ticker: exec.ticker, leg: { ...l, quantity: l.lot_size, entry_trade: null, exit_trade: null } });
  const buy = (option: "CE" | "PE", strike: number): OpenLeg =>
    oneLot({ ...sells[0], id: `hedge-${option}`, symbol: "", token: "", option, strike, position: "PositionType.Buy" });
  const ce = strikeAt(offsets.ce);
  const pe = strikeAt(offsets.pe);
  try {
    const without = await marginFor(sells.map(oneLot));
    const withHedge = await marginFor([...sells.map(oneLot), buy("CE", ce), buy("PE", pe)]);
    if (!without.total) throw new Error("calculator returned no margin for the sell legs");
    const ratio = withHedge.total / without.total;
    return { perLot: m.perLot! * ratio, ratio, ce, pe, basis: offsets.basis, error: null };
  } catch (err) {
    return { ...empty, ce, pe, basis: offsets.basis, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Follows a live batch until its legs fill, then records how much margin it freed. */
async function followBatch(
  acc: HedgeAccount,
  batch: HedgeBatch,
  executions: Execution[],
  slots: Slot[],
  free: () => Promise<number | null>,
  now: number,
) {
  const exec = executions
    .filter((e) => e.broker === acc.brokerId && e.strategy_id === batch.strategyId && istToMs(e.creation_ts) >= Date.parse(batch.at) - 60_000)
    .sort((a, b) => b.creation_ts.localeCompare(a.creation_ts))[0];
  if (exec) batch.executionId = exec._id;
  const legsFilled = !!exec && exec.legs.length > 0 && exec.legs.every((l) => filled(l.entry_trade));
  if (!legsFilled) {
    if (exec?.status === "StrategyStatus.Error" || now - Date.parse(batch.at) > HEDGE_FILL_TIMEOUT_MS) {
      batch.ok = false;
      batch.error = exec?.status === "StrategyStatus.Error" ? "AlgoTest marked the hedge execution as errored" : "hedge legs didn't fill within 3 minutes";
      log(acc, `hedge batch ${batch.index + 1} (${batch.lots} lots) failed: ${batch.error}`, "warn");
    }
    return;
  }
  if (now < (lastLegMs(exec) ?? now) + SETTLE_MS) return;
  const f = await free();
  if (f === null) return;
  batch.ok = true;
  batch.freeAfter = f;
  batch.freed = f - batch.freeBefore;
  log(acc, `hedge batch ${batch.index + 1} (${batch.lots} lots) filled; free margin ${rupees(batch.freeBefore)} → ${rupees(f)} (${batch.freed >= 0 ? "+" : ""}${rupees(batch.freed)})`);
  const unhedged = acc.unhedged?.perLot ?? 0;
  const openSells = slots.filter((s) => s.open).reduce((sum, s) => sum + s.lots, 0);
  const earlier = acc.placed.filter((p) => p !== batch && p.mode === "live" && p.ok);
  // Spare hedge buys beyond open sells often don't raise free margin yet — benefit shows when upcoming sells pair with them.
  const paired = Math.min(batch.lots, Math.max(0, openSells - earlier.reduce((sum, p) => sum + p.lots, 0)));
  const spare = Math.max(0, batch.lots - paired);
  const firstBatch = !earlier.length;
  if (unhedged && firstBatch && paired > 0) {
    const premium = exec.legs.reduce((sum, l) => sum + (l.entry_trade?.price ?? 0) * (l.entry_trade?.quantity ?? 0), 0);
    acc.hedgedFromBatch = { perLot: Math.max(0, unhedged - (batch.freed + premium) / paired), batch: batch.index + 1, pairedLots: paired };
    log(acc, `hedged margin ${rupees(acc.hedgedFromBatch.perLot)}/lot, from what batch ${batch.index + 1} freed across ${paired} open sell lots`);
  }
  if (spare > 0) {
    log(acc, `hedge batch ${batch.index + 1}: ${spare} lot(s) kept as spare cover for upcoming sells (free margin may not rise until those sells enter)`);
  }
  // Do NOT stop on low/zero freed: buy hedges are capacity for upcoming sell entries, not only relief on the current book.
  appendCapacityLog(acc, {
    entry: batch.forEntry,
    step: "hedge",
    detail: `batch ${batch.index + 1}: ${batch.strategy} × ${batch.lots} filled`,
    freeBefore: batch.freeBefore,
    freeAfter: f,
    released: batch.freed,
    lots: batch.lots,
    strategies: batch.forStrategies,
  });
}

function clearStaleNoBenefitStop(acc: HedgeAccount) {
  if (!acc.stopped || !STALE_NO_BENEFIT_STOP.test(acc.stopped)) return;
  log(acc, `clearing hedge stop — buy hedges build spare cover for upcoming sells; continue toward the daily limit (${acc.stopped})`);
  acc.stopped = null;
}

function openSellLots(slots: Slot[]): number {
  return slots.filter((s) => s.open).reduce((sum, s) => sum + s.lots, 0);
}

/** Live hedge executions we activated that still have open legs. */
function openPlacedHedges(acc: HedgeAccount, executions: Execution[]): HedgeBatch[] {
  return acc.placed.filter((p) => {
    if (p.mode !== "live" || p.ok === false || p.unwoundAt || !p.executionId) return false;
    const e = executions.find((x) => x._id === p.executionId);
    return !!e && e.legs.some((l) => filled(l.entry_trade) && !filled(l.exit_trade));
  });
}

/**
 * If open sells dropped since we hedged (SL/exit) and the upcoming entry now fits naked,
 * square off our hedge buys — free margin after a hedge fill is inflated by those buys, so we
 * only unwind when the sell book actually changed.
 */
async function unwindHedgesIfSolvent(
  acc: HedgeAccount,
  slots: Slot[],
  executions: Execution[],
  forEntry: string,
  nakedNeeded: number,
  usable: number,
  freeNow: number,
  now: number,
  unhedged: number,
): Promise<void> {
  const disarm = () => {
    acc.unwindArmed = null;
  };
  if (nakedNeeded > usable || acc.noUnwind) return disarm();
  const sellsNow = openSellLots(slots);
  const allOpen = openPlacedHedges(acc, executions);
  const open = allOpen.filter((p) => {
    const atPlace = p.openSellLotsAtPlace;
    if (now - Date.parse(p.at) < MIN_UNWIND_AGE_MS) return false; // just placed: not an orphan yet
    return atPlace === undefined || sellsNow < atPlace;
  });
  if (!open.length) return disarm();

  // Keep the hedge if ANY pending entry today would no longer fit once it is gone. Without the hedge the
  // open sells that it covered need their full margin again, and every pending entry that overlaps
  // (entered by T, still holding at T) needs unhedged margin as well.
  const hedged = hedgedPerLot(acc, false);
  if (hedged === null) return disarm(); // can't price the lost cover, so don't gamble
  const unwindLots = open.reduce((s, p) => s + p.lots, 0);
  const openHedgeLots = allOpen.reduce((s, p) => s + p.lots, 0);
  const remainingCover = openHedgeLots - unwindLots;
  const lostPerLot = Math.max(0, unhedged - hedged);
  const pending = slots.filter((s) => s.state === "pending" && s.entryMs > now);
  let worst: { at: number; need: number; lots: number } | null = null;
  for (const T of new Set(pending.map((s) => s.entryMs))) {
    const newLots = pending.filter((s) => s.entryMs <= T && s.exitMs > T).reduce((s, x) => s + x.lots, 0);
    const holding = slots.filter((s) => s.open && s.exitMs > T).reduce((s, x) => s + x.lots, 0);
    const lostCover = Math.max(0, Math.min(holding, openHedgeLots) - Math.min(holding, remainingCover));
    const need = newLots * unhedged + lostCover * lostPerLot;
    if (!worst || need > worst.need) worst = { at: T, need, lots: newLots };
  }
  if (worst && worst.need > usable) {
    disarm();
    const hold = `${hhmm(worst.at)}:${Math.round(worst.need)}`;
    if (acc.unwindHold !== hold) {
      acc.unwindHold = hold;
      log(
        acc,
        `keeping hedge: ${hhmm(worst.at)} entry (${worst.lots} lots with overlapping pending) would need ${rupees(worst.need)} without it vs ${rupees(usable)} usable`,
      );
    }
    return;
  }
  acc.unwindHold = null;

  // Two passes (20s apart) must agree before squaring off; free margin readings flicker.
  const sig = open.map((p) => p.executionId).join(",");
  if (acc.unwindArmed !== sig) {
    acc.unwindArmed = sig;
    return;
  }
  acc.unwindArmed = null;
  const ids = open.map((p) => p.executionId!).filter(Boolean);
  const what = open.map((p) => `${p.strategy} × ${p.lots}`).join("; ");
  try {
    await squareOffExecutions(acc.brokerId, ids);
    const at = new Date().toISOString();
    for (const p of open) p.unwoundAt = at;
    appendCapacityLog(acc, {
      entry: forEntry,
      step: "fits",
      detail: `unwound hedge after sells exited: ${what}`,
      needed: nakedNeeded,
      usable,
      freeAfter: freeNow,
      lots: open.reduce((s, p) => s + p.lots, 0),
      strategies: open.map((p) => p.strategy),
    });
    log(
      acc,
      `unwound hedge for ${forEntry}: ${what} — open sells ${sellsNow} (was ≥${Math.min(...open.map((p) => p.openSellLotsAtPlace ?? sellsNow + 1))}); ${rupees(nakedNeeded)} now fits in ${rupees(usable)} usable`,
      "warn",
    );
  } catch (err) {
    log(acc, `unwind hedge for ${forEntry} failed: ${err instanceof Error ? err.message : String(err)}`, "warn");
  }
}

async function planAccount(b: AlgoBroker, store: HedgeStore, executions: Execution[], mode: HedgeMode, now: number) {
  const acc: HedgeAccount = (store.accounts[b._id] ??= {
    brokerId: b._id,
    alias: b.alias,
    batches: [],
    unhedged: null,
    hedged: null,
    placed: [],
    stopped: null,
    events: [],
  });
  clearStaleNoBenefitStop(acc);
  await planBatches(acc, hedgeLimitFor(b, executions), mode, executions, store.lots);
  const slots = await slotsFor(b._id, executions, store.lots);
  if (!slots.length) return;

  let cached: Funds | null | undefined;
  const funds = async () => {
    if (cached === undefined) {
      const { funds: f, brokerApiError } = await accountFunds(b);
      cached = f ? { available: f.available, used: f.used } : null;
      if (cached === null) console.warn(`[hedge] ${b.alias}: free margin unavailable: ${brokerApiError}`);
    }
    return cached;
  };
  const free = async () => (await funds())?.available ?? null;

  if (slots.every((s) => s.state === "pending")) {
    const f = await free();
    if (f !== null) acc.opening = { free: f, at: new Date().toISOString() };
  }

  const pendingLive = acc.placed.find((p) => p.mode === "live" && p.ok === null);
  if (pendingLive) {
    await followBatch(acc, pendingLive, executions, slots, free, now);
    if (pendingLive.ok === null) return;
  }

  // Any hedge already on the account (placed here or by hand) would understate the unhedged figure.
  const hedgeOn =
    acc.placed.some((p) => p.mode === "live" && p.ok !== false) ||
    executions.some((e) => e.broker === b._id && HEDGE_NAME.test(e.name) && e.legs.some((l) => filled(l.entry_trade) && !filled(l.exit_trade)));
  const sinceOpen = !hedgeOn && (await measureSinceOpen(acc, slots, executions, funds));
  if (!sinceOpen && (await advanceMeasurement(acc, "unhedged", slots, free, now))) return;
  if (acc.unhedged?.perLot && !acc.hedgedEstimate) {
    acc.hedgedEstimate = await estimateHedged(acc, executions);
    const e = acc.hedgedEstimate;
    log(acc, e.perLot ? `hedged margin estimate ${rupees(e.perLot)}/lot (calculator, CE ${e.ce} / PE ${e.pe}; ${e.basis})` : `hedged margin estimate failed: ${e.error}`);
  }
  if (mode === "live" && (acc.hedged || (activeBatches(acc, "live").some((p) => p.ok) && spareCover(acc, mode, slots) > 0))) {
    await advanceMeasurement(acc, "hedged", slots, free, now);
  }

  const unhedged = plannedUnhedged(acc);
  if (mode === "off" || acc.stopped || !unhedged) return;
  const [h, mi] = hhmm(now).split(":").map(Number);
  if (h * 60 + mi >= LAST_HEDGE_MINUTES) return;

  const upcoming = slots.filter((s) => s.state === "pending" && s.entryMs > now && s.entryMs - now <= LEAD_MS);
  if (!upcoming.length) return;
  const forEntry = hhmm(upcoming[0].entryMs);
  const placed = activeBatches(acc, mode);
  const retrying = acc.placed.find((p) => p.mode === mode && p.ok === false && p.attempts < MAX_ATTEMPTS && p.forEntry === forEntry);
  // Dry run can't see a hedge's effect, so it plans at most one batch per entry.
  if (mode === "dry-run" && placed.some((p) => p.forEntry === forEntry)) return;
  const { used, left, activations, strategyLeft } = await planBatches(
    acc,
    hedgeLimitFor(b, executions),
    mode,
    executions,
    store.lots,
  );
  const index = retrying?.index ?? placed.length;

  const lots = upcoming.reduce((s, x) => s + x.lots, 0);
  const needed = marginNeeded(lots, spareCover(acc, mode, slots), unhedged, mode === "live" ? hedgedPerLot(acc, false) : null);
  const f = await free();
  if (f === null) return;

  const hedgeLeft = left > 0 && strategyLeft > 0 && index < acc.batches.length;
  const usable = f * BUFFER;
  const fitsNow = needed <= usable;
  const oneLot = hedgedPerLot(acc, false) ?? unhedged;
  const prevPlan = acc.capacityPlan?.entry === forEntry ? acc.capacityPlan : null;

  if (fitsNow) {
    acc.earlyCloseArmed = null;
    acc.hedgeArmed = null;
    if (acc.capacityPlan?.entry === forEntry && !acc.capacityPlan.fits) {
      setCapacityPlan(acc, {
        entry: forEntry,
        forecastLots: lots,
        needed,
        usable,
        hedgeExhausted: !hedgeLeft,
        earlyClose: "not-needed",
        fits: true,
      });
      appendCapacityLog(acc, {
        entry: forEntry,
        step: "fits",
        detail: `${lots} lots now fit in ${rupees(usable)} usable (${Math.round(BUFFER * 100)}% of free)`,
        forecastLots: lots,
        needed,
        usable,
        freeAfter: f,
      });
    }
    // Naked fit + fewer open sells than at hedge place → SL/exit freed the book; drop orphan hedges.
    if (mode === "live") {
      const nakedNeeded = marginNeeded(lots, 0, unhedged, null);
      await unwindHedgesIfSolvent(acc, slots, executions, forEntry, nakedNeeded, f * BUFFER, f, now, unhedged);
    }
    // Stop when the entry fits — do not burn more AlgoTest hedge credits as "spare cover".
    return;
  }

  if (!prevPlan || prevPlan.forecastLots !== lots || Math.abs(prevPlan.needed - needed) > 1) {
    appendCapacityLog(acc, {
      entry: forEntry,
      step: "forecast",
      detail: `${lots} lots need ${rupees(needed)}; usable ${rupees(usable)} — short ${rupees(needed - usable)}`,
      forecastLots: lots,
      needed,
      usable,
      freeBefore: f,
      strategies: upcoming.map((s) => s.name),
    });
  }
  setCapacityPlan(acc, {
    entry: forEntry,
    forecastLots: lots,
    needed,
    usable,
    hedgeExhausted: !hedgeLeft,
    earlyClose: hedgeLeft
      ? "not-needed"
      : !getSettings().autoEarlyClose
        ? "skipped-disabled"
        : prevPlan?.earlyClose === "done" || prevPlan?.earlyClose === "skipped-no-candidates"
          ? prevPlan.earlyClose
          : "pending",
    fits: false,
  });

  if (!hedgeLeft || upcoming[0].entryMs - now <= SUGGEST_CLOSE_BEFORE_MS) {
    suggestEarlyClose(acc, slots, executions, upcoming[0].entryMs, needed, usable, oneLot);
  }
  if (!hedgeLeft && mode === "live" && getSettings().autoEarlyClose && upcoming[0].entryMs - now <= CLOSE_BEFORE_MS) {
    // Free margin readings flicker; act only when two passes in a row (20s apart) see the entry short.
    const entry = hhmm(upcoming[0].entryMs);
    // Drop a stale arm from a prior entry so the two-pass gate starts fresh for this one.
    if (acc.earlyCloseArmed && acc.earlyCloseArmed !== entry) acc.earlyCloseArmed = null;
    if (acc.earlyCloseArmed === entry) await closeEarly(acc, slots, executions, upcoming[0].entryMs, needed, usable, oneLot);
    else acc.earlyCloseArmed = entry;
  }
  if (!hedgeLeft) {
    if (acc.capacityPlan?.earlyClose === "pending" && acc.earlyClose?.entry === forEntry && !acc.earlyClose.picked.length) {
      setCapacityPlan(acc, { entry: forEntry, earlyClose: "skipped-no-candidates", hedgeExhausted: true, fits: false });
    }
    return;
  }

  const gate = canPlaceHedgeStrategy(acc, mode, executions, store);
  if (!retrying && !gate.ok) {
    log(acc, `skip hedge: ${gate.detail}`, "warn");
    setCapacityPlan(acc, { entry: forEntry, hedgeExhausted: true, fits: false });
    return;
  }
  if (retrying && retrying.lots > left) retrying.lots = left;

  // Two-pass arm (same idea as early-close): one short tick only arms; next short tick places.
  if (!retrying && mode === "live") {
    if (acc.hedgeArmed && acc.hedgeArmed !== forEntry) acc.hedgeArmed = null;
    if (acc.hedgeArmed !== forEntry) {
      acc.hedgeArmed = forEntry;
      log(acc, `hedge armed for ${forEntry}: short ${rupees(needed - usable)}; confirming next pass before placing`);
      return;
    }
  }

  const dte = dteOf(upcoming[0], executions);
  const strategyName = dte === null ? null : hedgeStrategyName(upcoming[0].ticker, dte);
  const sellsNow = openSellLots(slots);
  const batch: HedgeBatch = retrying ?? {
    index,
    lots: acc.batches[index],
    strategy: strategyName ?? `${upcoming[0].ticker} HEDGE (expiry unknown)`,
    strategyId: null,
    forEntry,
    forStrategies: upcoming.map((s) => s.name),
    needed,
    freeBefore: f,
    mode,
    at: new Date().toISOString(),
    attempts: 0,
    ok: mode === "dry-run" ? true : null,
    error: null,
    executionId: null,
    freeAfter: null,
    freed: null,
    openSellLotsAtPlace: sellsNow,
  };
  if (!retrying) acc.placed.push(batch);
  batch.attempts++;
  const why = `${lots} lots entering at ${forEntry} need ${rupees(needed)}, ${Math.round(BUFFER * 100)}% of free margin is ${rupees(usable)}; ${used + batch.lots}/${acc.limit} hedge lots, ${activations + 1}/${MAX_HEDGE_BATCHES} strategies, hedge credits ${hedgesTodayCount(executions, store) + (retrying ? 0 : 1)}/${hedgeReserveSetting()}`;

  if (mode === "dry-run") {
    log(acc, `DRY RUN: would activate ${batch.strategy} × ${batch.lots} lots now (batch ${index + 1}/${MAX_HEDGE_BATCHES}) - ${why}`);
    acc.hedgeArmed = null;
    return;
  }
  try {
    if (!strategyName) throw new Error(`can't tell whether ${upcoming[0].name} trades expiry day`);
    // Fresh free read right before activate — abort if the book became solvent (e.g. SL).
    cached = undefined;
    const fNow = await free();
    if (fNow === null) throw new Error("free margin unavailable at activate");
    const usableNow = fNow * BUFFER;
    const neededNow = marginNeeded(lots, spareCover(acc, mode, slots), unhedged, hedgedPerLot(acc, false));
    if (neededNow <= usableNow) {
      batch.ok = false;
      batch.error = "aborted: entry fits before activate";
      acc.hedgeArmed = null;
      log(acc, `hedge batch ${index + 1} aborted: ${lots} lots now fit in ${rupees(usableNow)} usable (was short)`, "warn");
      appendCapacityLog(acc, {
        entry: forEntry,
        step: "fits",
        detail: `aborted hedge activate — now fits in ${rupees(usableNow)} usable`,
        forecastLots: lots,
        needed: neededNow,
        usable: usableNow,
        freeAfter: fNow,
      });
      return;
    }
    if (fNow <= 0) throw new Error(`no free margin left to pay for the hedge (${rupees(fNow)})`);
    const strategy = await hedgeStrategy(strategyName);
    batch.strategyId = strategy._id;
    batch.ok = null;
    batch.error = null;
    batch.freeBefore = fNow;
    batch.openSellLotsAtPlace = openSellLots(slots);
    await activateWithLots(strategy, b._id, batch.lots);
    acc.hedgeArmed = null;
    log(acc, `activated ${strategyName} × ${batch.lots} lots (batch ${index + 1}/${MAX_HEDGE_BATCHES}) - ${why}`, "warn");
  } catch (err) {
    batch.ok = false;
    batch.error = err instanceof Error ? err.message : String(err);
    acc.hedgeArmed = null;
    log(acc, `hedge batch ${index + 1} (${batch.lots} lots) not placed: ${batch.error}`, "warn");
  }
}

const closeReason = (c: CloseCandidate) => `${c.why}, ${rupees(c.remaining)} premium left`;

function recordDecision(acc: HedgeAccount, plan: EarlyClosePlan, action: EarlyCloseDecision["action"], error: string | null = null) {
  const strategies = plan.candidates
    .filter((c) => plan.picked.includes(c.executionId))
    .map((c) => ({ name: c.name, lots: c.lots, reason: closeReason(c) }));
  const decision = { at: new Date().toISOString(), entry: plan.entry, action, shortfall: plan.shortfall, frees: plan.frees, strategies, note: plan.note, error };
  acc.earlyCloseLog = [...(acc.earlyCloseLog ?? []), decision];
}

/**
 * Logs which open strategies closing early would make room for an entry.
 * Locked once a suggestion with picks (or a close) exists for that entry; a prior
 * "no-candidates" is re-checked each pass so strategies that later hit the day's capture bar still show up.
 */
function suggestEarlyClose(acc: HedgeAccount, slots: Slot[], executions: Execution[], entryMs: number, needed: number, usable: number, oneLot: number) {
  const entry = hhmm(entryMs);
  const prev = acc.earlyClose?.entry === entry ? acc.earlyClose : null;
  if (prev?.closedAt || (prev && prev.picked.length > 0)) return;
  const plan = earlyClosePlan(acc.brokerId, slots, executions, entryMs, needed, usable, oneLot);
  const picked = plan.candidates.filter((c) => plan.picked.includes(c.executionId));
  // Same empty result already logged for this entry — don't spam the decision log.
  if (prev && !prev.picked.length && !picked.length) return;
  acc.earlyClose = plan;
  recordDecision(acc, plan, picked.length ? "suggested" : "no-candidates");
  const why = picked.length
    ? picked.map((c) => `${c.name} ×${c.lots} (${closeReason(c)})`).join("; ")
    : plan.note;
  if (!picked.length) {
    setCapacityPlan(acc, { entry, earlyClose: "skipped-no-candidates", earlyCloseWhy: why, hedgeExhausted: true, fits: false });
  } else if (!getSettings().autoEarlyClose) {
    setCapacityPlan(acc, { entry, earlyClose: "skipped-disabled", earlyCloseWhy: why, hedgeExhausted: true, fits: false });
  } else {
    setCapacityPlan(acc, { entry, earlyClose: "pending", earlyCloseWhy: why, hedgeExhausted: true, fits: false });
  }
  log(
    acc,
    picked.length
      ? `SUGGEST early close for the ${entry} entry (${rupees(plan.shortfall)} short): ${picked.map((c) => `${c.name} ×${c.lots} (${closeReason(c)})`).join("; ")} - frees about ${rupees(plan.frees)}. ${plan.note}`
      : `no early close for the ${entry} entry (${rupees(plan.shortfall)} short): ${plan.note}`,
    picked.length ? "warn" : "info",
  );
}

/**
 * Squares off the strategies an early-close plan picks, re-planned at current prices and margin.
 * Once per entry: whatever the outcome, the entry isn't revisited.
 */
async function closeEarly(acc: HedgeAccount, slots: Slot[], executions: Execution[], entryMs: number, needed: number, usable: number, oneLot: number) {
  const entry = hhmm(entryMs);
  if (acc.earlyClose?.entry === entry && acc.earlyClose.closedAt) return;
  const plan: EarlyClosePlan = {
    ...earlyClosePlan(acc.brokerId, slots, executions, entryMs, needed, usable, oneLot),
    closedAt: new Date().toISOString(),
    closed: [],
    closeError: null,
  };
  acc.earlyClose = plan;
  const picked = plan.candidates.filter((c) => plan.picked.includes(c.executionId));
  if (!picked.length) {
    recordDecision(acc, plan, "nothing-closed");
    setCapacityPlan(acc, { entry, earlyClose: "skipped-no-candidates", earlyCloseWhy: plan.note, hedgeExhausted: true, fits: false });
    log(acc, `early close for the ${entry} entry: nothing closed (${rupees(plan.shortfall)} short) - ${plan.note}`);
    return;
  }
  const what = picked.map((c) => `${c.name} ×${c.lots} (${closeReason(c)})`).join("; ");
  const freeBefore = usable; // usable is buffer-applied; log expected free for journal
  try {
    await squareOffExecutions(acc.brokerId, picked.map((c) => c.executionId));
    plan.closed = picked.map((c) => c.executionId);
    recordDecision(acc, plan, "closed");
    setCapacityPlan(acc, { entry, earlyClose: "done", earlyCloseWhy: what, hedgeExhausted: true, fits: false });
    appendCapacityLog(acc, {
      entry,
      step: "early-close",
      detail: `closed to free margin for the ${entry} entry: ${what}`,
      needed,
      usable,
      freeBefore,
      released: plan.frees,
      lots: picked.reduce((s, c) => s + c.lots, 0),
      strategies: picked.map((c) => c.name),
    });
    log(acc, `CLOSED early for the ${entry} entry (${rupees(plan.shortfall)} short): ${what} - frees about ${rupees(plan.frees)}`, "warn");
  } catch (err) {
    plan.closeError = err instanceof Error ? err.message : String(err);
    recordDecision(acc, plan, "failed", plan.closeError);
    // Still mark done so lot-cut is not blocked forever on a failed square-off.
    setCapacityPlan(acc, { entry, earlyClose: "done", earlyCloseWhy: `${what} — close failed: ${plan.closeError}`, hedgeExhausted: true, fits: false });
    log(acc, `early close for the ${entry} entry FAILED: ${what} - ${plan.closeError}`, "warn");
  }
}

let planning = false;

/** One planner pass over every account; the margin watcher calls this every 20s in market hours. */
export async function runHedgePlanner(): Promise<void> {
  if (planning) return;
  planning = true;
  try {
    const mode = getSettings().hedgeMode;
    const date = istDate();
    const now = Date.now();
    const [executions, brokers] = await Promise.all([getLiveExecutions(), getBrokers()]);
    const today = executions.filter((e) => e.creation_ts.slice(0, 10) === date);
    const store = loadHedgeStore(date);
    for (const b of brokers.filter((x) => x.configured)) {
      try {
        await planAccount(b, store, today, mode, now);
      } catch (err) {
        console.error(`[hedge] ${b.alias}: planner failed:`, err instanceof Error ? err.message : err);
      }
    }
    kvSet(storeKey(date), store);
  } finally {
    planning = false;
  }
}

/**
 * Operator override: place ONE extra hedge batch on a broker even though its 3-strategy / credit caps are
 * used up (e.g. earlier unwinds spent the slots and left no live cover). Still bounded by the day's hedge-lot
 * limit counted against LIVE hedges only, and needs free margin to pay for the buys.
 */
export async function placeExtraHedge(brokerId: string, lots: number, entry: string): Promise<{ placed: boolean; detail: string; lots?: number }> {
  if (getSettings().hedgeMode !== "live") return { placed: false, detail: "hedge mode is not live" };
  const date = istDate();
  const [h, mi] = hhmm(Date.now()).split(":").map(Number);
  if (h * 60 + mi >= LAST_HEDGE_MINUTES) return { placed: false, detail: "past last hedge time" };
  const [brokers, executions] = await Promise.all([getBrokers(), getLiveExecutions()]);
  const b = brokers.find((x) => x._id === brokerId);
  if (!b?.configured) return { placed: false, detail: "broker not configured" };
  const today = executions.filter((e) => e.creation_ts.slice(0, 10) === date);
  const store = loadHedgeStore(date);
  const acc = store.accounts[b._id];
  if (!acc) return { placed: false, detail: "no hedge plan for this account today" };
  if (acc.placed.some((p) => p.mode === "live" && p.ok === null)) return { placed: false, detail: "prior hedge batch still filling" };

  const limit = hedgeLimitFor(b, today);
  const liveLots = acc.placed.filter((p) => p.mode === "live" && p.ok !== false && !p.unwoundAt).reduce((s, p) => s + p.lots, 0);
  const room = Math.max(0, limit - liveLots);
  const batchLots = Math.min(Math.floor(lots), room);
  if (batchLots <= 0) return { placed: false, detail: `no room: ${liveLots}/${limit} live hedge lots` };

  const expiry = tradesExpiryToday(b._id, today);
  let strategyName: string;
  try {
    strategyName = hedgeStrategyName(extraHedgeTicker(b._id, today, date), expiry === false ? 1 : 0);
  } catch (err) {
    return { placed: false, detail: err instanceof Error ? err.message : String(err) };
  }
  const { funds } = await accountFunds(b);
  const f = funds?.available ?? null;
  if (f === null || f <= 0) return { placed: false, detail: "no free margin to pay for hedge" };

  const batch: HedgeBatch = {
    index: activeBatches(acc, "live").length,
    lots: batchLots,
    strategy: strategyName,
    strategyId: null,
    forEntry: entry,
    forStrategies: ["manual extra hedge"],
    needed: 0,
    freeBefore: f,
    mode: "live",
    at: new Date().toISOString(),
    attempts: 1,
    ok: null,
    error: null,
    executionId: null,
    freeAfter: null,
    freed: null,
    openSellLotsAtPlace: openSellLots(await slotsFor(b._id, today, store.lots)),
  };
  try {
    const strategy = await hedgeStrategy(strategyName);
    batch.strategyId = strategy._id;
    await activateWithLots(strategy, b._id, batch.lots);
    acc.placed.push(batch);
    acc.noUnwind = acc.noUnwind ?? `manual extra hedge at ${entry}`;
    log(acc, `MANUAL extra hedge: activated ${strategyName} × ${batch.lots} lots for the ${entry} entry (live hedge lots ${liveLots} → ${liveLots + batch.lots}/${limit}; caps overridden by operator)`, "warn");
    appendCapacityLog(acc, { entry, step: "hedge", detail: `manual extra batch: ${strategyName} × ${batch.lots}`, freeBefore: f, lots: batch.lots, strategies: ["manual extra hedge"] });
    kvSet(storeKey(date), store);
    return { placed: true, detail: `activated ${strategyName} × ${batch.lots}`, lots: batch.lots };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log(acc, `MANUAL extra hedge failed: ${detail}`, "warn");
    kvSet(storeKey(date), store);
    return { placed: false, detail };
  }
}

/**
 * After a margin reject with hedge capacity left: place the next hedge batch immediately
 * (AlgoTest hedge strategies start 09:17 so they enter on activate). Used by margin-retry
 * so we don't wait for a future slot the planner's lead window already left.
 */
export async function placeReactiveHedgeForBroker(
  brokerId: string,
  opts: { entry: string; ticker: string; strategyName: string; lotsNeeded: number },
): Promise<{ placed: boolean; detail: string; lots?: number }> {
  const mode = getSettings().hedgeMode;
  if (mode !== "live") return { placed: false, detail: `hedge mode is ${mode}` };
  const date = istDate();
  const [h, mi] = hhmm(Date.now()).split(":").map(Number);
  if (h * 60 + mi >= LAST_HEDGE_MINUTES) return { placed: false, detail: "past last hedge time" };

  const [brokers, executions] = await Promise.all([getBrokers(), getLiveExecutions()]);
  const b = brokers.find((x) => x._id === brokerId);
  if (!b?.configured) return { placed: false, detail: "broker not configured" };
  const today = executions.filter((e) => e.creation_ts.slice(0, 10) === date);
  const store = loadHedgeStore(date);
  const acc: HedgeAccount = (store.accounts[b._id] ??= {
    brokerId: b._id,
    alias: b.alias,
    batches: [],
    unhedged: null,
    hedged: null,
    placed: [],
    stopped: null,
    events: [],
  });
  if (acc.stopped && !STALE_NO_BENEFIT_STOP.test(acc.stopped)) {
    return { placed: false, detail: `hedges stopped (${acc.stopped})` };
  }
  clearStaleNoBenefitStop(acc);
  // An entry was rejected for margin: keep every hedge we hold for the rest of the day.
  if (!acc.noUnwind) {
    acc.noUnwind = `margin reject on ${opts.strategyName} at ${opts.entry}`;
    kvSet(storeKey(date), store);
  }
  if (acc.placed.some((p) => p.mode === "live" && p.ok === null)) {
    return { placed: false, detail: "prior hedge batch still filling" };
  }

  const { used, left, activations, strategyLeft } = await planBatches(acc, hedgeLimitFor(b, today), "live", today, store.lots);
  const gate = canPlaceHedgeStrategy(acc, "live", today, store);
  if (left <= 0 || strategyLeft <= 0 || !gate.ok) {
    setCapacityPlan(acc, { entry: opts.entry, hedgeExhausted: true, fits: false });
    kvSet(storeKey(date), store);
    return {
      placed: false,
      detail: !gate.ok
        ? gate.detail
        : strategyLeft <= 0
          ? `hedge strategy cap reached (${activations}/${MAX_HEDGE_BATCHES})`
          : `hedge lot limit reached (${used}/${acc.limit ?? used})`,
    };
  }

  const index = activeBatches(acc, "live").length;
  if (index >= MAX_HEDGE_BATCHES) {
    return { placed: false, detail: `hedge strategy cap reached (${index}/${MAX_HEDGE_BATCHES})` };
  }
  const batchLots = Math.min(acc.batches[index] ?? left, left);
  if (batchLots <= 0) {
    return { placed: false, detail: `no batch size left under ${MAX_HEDGE_BATCHES}-strategy cap` };
  }
  const expiry = tradesExpiryToday(b._id, today);
  const dte = expiry === false ? 1 : 0;
  const strategyName = hedgeStrategyName(opts.ticker || extraHedgeTicker(b._id, today, date), dte);
  const { funds } = await accountFunds(b);
  const f = funds?.available ?? null;
  if (f === null || f <= 0) return { placed: false, detail: "no free margin to pay for hedge" };

  const batch: HedgeBatch = {
    index,
    lots: batchLots,
    strategy: strategyName,
    strategyId: null,
    forEntry: opts.entry,
    forStrategies: [opts.strategyName],
    needed: 0,
    freeBefore: f,
    mode: "live",
    at: new Date().toISOString(),
    attempts: 1,
    ok: null,
    error: null,
    executionId: null,
    freeAfter: null,
    freed: null,
  };
  try {
    const strategy = await hedgeStrategy(strategyName);
    batch.strategyId = strategy._id;
    await activateWithLots(strategy, b._id, batch.lots);
    acc.placed.push(batch);
    setCapacityPlan(acc, {
      entry: opts.entry,
      forecastLots: opts.lotsNeeded,
      hedgeExhausted: used + batch.lots >= (acc.limit ?? used + batch.lots) || activations + 1 >= MAX_HEDGE_BATCHES,
      earlyClose: "not-needed",
      fits: false,
    });
    log(
      acc,
      `reactive hedge: activated ${strategyName} × ${batch.lots} after margin reject on ${opts.strategyName} (${used + batch.lots}/${acc.limit} lots, ${activations + 1}/${MAX_HEDGE_BATCHES} strategies)`,
      "warn",
    );
    appendCapacityLog(acc, {
      entry: opts.entry,
      step: "hedge",
      detail: `reactive batch ${index + 1}/${MAX_HEDGE_BATCHES}: ${strategyName} × ${batch.lots} (after reject)`,
      freeBefore: f,
      lots: batch.lots,
      strategies: [opts.strategyName],
      forecastLots: opts.lotsNeeded,
    });
    kvSet(storeKey(date), store);
    gateCache = null;
    return { placed: true, detail: `activated ${strategyName} × ${batch.lots}`, lots: batch.lots };
  } catch (err) {
    batch.ok = false;
    batch.error = err instanceof Error ? err.message : String(err);
    acc.placed.push(batch);
    log(acc, `reactive hedge failed: ${batch.error}`, "warn");
    kvSet(storeKey(date), store);
    return { placed: false, detail: batch.error };
  }
}

export interface ForecastRow {
  entry: string;
  strategies: string[];
  lots: number;
  needed: number;
  freeAfter: number;
  fits: boolean;
}

export interface HedgeAccountView extends HedgeAccount {
  brokerType: string;
  free: number | null;
  freeSource: string | null;
  openLots: number;
  spareCover: number;
  hedgeLotsUsed: number;
  ticker: string | null;
  mixedIndex: boolean;
  forecast: ForecastRow[];
  firstShortfall: string | null; // "HH:mm" of the first entry that won't fit
  earlyClosePreview: EarlyClosePlan | null; // what closing early would do for that entry, at today's prices
}

export interface HedgeStrategyCheck {
  name: string;
  found: boolean;
  configSaved: boolean | null;
}

/** The day's plan per account, with a forecast walking the remaining entries against live free margin. */
export async function hedgeOverview(): Promise<{ mode: HedgeMode; date: string; buffer: number; leadMinutes: number; accounts: HedgeAccountView[] }> {
  const mode = getSettings().hedgeMode;
  const date = istDate();
  const now = Date.now();
  const [executions, brokers] = await Promise.all([getLiveExecutions(), getBrokers()]);
  const today = executions.filter((e) => e.creation_ts.slice(0, 10) === date);
  const store = loadHedgeStore(date);

  const accounts = await Promise.all(
    brokers
      .filter((b) => b.configured)
      .map(async (b): Promise<HedgeAccountView> => {
        const acc = store.accounts[b._id] ?? {
          brokerId: b._id,
          alias: b.alias,
          batches: [],
          unhedged: null,
          hedged: null,
          placed: [],
          stopped: null,
          events: [],
        };
        const viewMode = mode === "off" ? "dry-run" : mode;
        const cache = { ...store.lots };
        const [slots, { funds }, { used }] = await Promise.all([
          slotsFor(b._id, today, cache),
          accountFunds(b, { login: "never" }),
          planBatches(acc, hedgeLimitFor(b, today), viewMode, today, cache),
        ]);
        let cover = spareCover(acc, viewMode, slots);
        let free = funds?.available ?? null;
        const forecast: ForecastRow[] = [];
        let firstShortfall: string | null = null;
        let earlyClosePreview: EarlyClosePlan | null = null;
        const unhedged = acc.unhedged?.perLot;
        if (unhedged && free !== null) {
          const groups = new Map<string, Slot[]>();
          for (const s of slots.filter((x) => x.state === "pending" && x.entryMs > now)) {
            groups.set(hhmm(s.entryMs), [...(groups.get(hhmm(s.entryMs)) ?? []), s]);
          }
          // Margin comes back at each strategy's scheduled exit (early SL/target exits aren't known ahead).
          const holding = slots.filter((s) => s.open).map((s) => ({ exitMs: s.exitMs, margin: s.lots * unhedged }));
          for (const [entry, group] of groups) {
            const entryMs = group[0].entryMs;
            for (const h of holding.filter((x) => x.exitMs <= entryMs && x.margin)) {
              free += h.margin;
              h.margin = 0;
            }
            const lots = group.reduce((sum, s) => sum + s.lots, 0);
            const needed = marginNeeded(lots, cover, plannedUnhedged(acc) ?? unhedged, hedgedPerLot(acc, true));
            const fits = needed <= free * BUFFER;
            if (!fits) firstShortfall ??= entry;
            free -= needed;
            cover = Math.max(0, cover - lots);
            group.forEach((s) => holding.push({ exitMs: s.exitMs, margin: (needed * s.lots) / lots }));
            forecast.push({ entry, strategies: group.map((s) => s.name), lots, needed, freeAfter: free, fits });
            if (!fits && !earlyClosePreview) {
              const oneLot = hedgedPerLot(acc, true) ?? unhedged;
              const usable = (free + needed) * BUFFER;
              earlyClosePreview = earlyClosePlan(b._id, slots, today, entryMs, needed, usable, oneLot);
            }
          }
        }
        const book = accountIndex(b._id, today, date);
        return {
          ...acc,
          brokerType: b.broker.replace("Broker.", ""),
          free: funds?.available ?? null,
          freeSource: funds?.source ?? null,
          openLots: slots.filter((s) => s.open).reduce((sum, s) => sum + s.lots, 0),
          spareCover: spareCover(acc, viewMode, slots),
          hedgeLotsUsed: used,
          ticker: book.ticker,
          mixedIndex: book.mixed,
          forecast,
          firstShortfall,
          earlyClosePreview,
        };
      }),
  );
  return { mode, date, buffer: BUFFER, leadMinutes: LEAD_MS / 60_000, accounts };
}

/** Names of hedge strategies that are missing, or found but without a saved Edit Execution config. */
export function hedgeStrategiesNotReady(checks: HedgeStrategyCheck[]): string[] {
  return hedgeChecksNotReady(checks);
}

/** Refuse to activate trading strategies unless the needed hedge strategies are saved and ready in AlgoTest. */
export async function assertHedgeStrategiesReady(tickers?: string[] | null): Promise<void> {
  const missing = hedgeStrategiesNotReady(await hedgeStrategyChecks(tickers));
  if (missing.length) {
    throw new Error(`Hedge strategies are not ready in AlgoTest, so strategies were not activated: ${missing.join("; ")}`);
  }
}

/** Whether the hedge strategies for these indexes exist and have an execution config saved. */
export async function hedgeStrategyChecks(tickers?: string[] | null): Promise<HedgeStrategyCheck[]> {
  const names = hedgeStrategyNamesFor(tickers);
  return Promise.all(
    names.map(async (name) => {
      const s = await hedgeStrategy(name).catch(() => null);
      if (!s) return { name, found: false, configSaved: null };
      const config = await getStrategyExecutionConfig(s._id).catch(() => null);
      return { name, found: true, configSaved: config ? !!config.execution_config_extra : null };
    }),
  );
}
