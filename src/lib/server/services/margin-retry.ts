import "server-only";

import type { AlgoBroker, Execution, ExecutionInfo, ExecutionLeg } from "@/lib/algotest/types";
import { filled, isLegOpen, legSign, strategyKey } from "@/lib/analytics/positions";
import { istDate, istMinute, istToMs } from "@/lib/analytics/time";
import { getBrokers, getExecutionInfo, getLiveExecutions } from "@/lib/server/algotest/client";
import { brokerPositions, type BrokerKind } from "@/lib/server/brokers";
import { contractKey } from "@/lib/server/brokers/types";
import { kvGet, kvSet } from "@/lib/server/db";
import { accountFunds, type AccountFunds, type FundsSource } from "@/lib/server/services/funds";
import {
  HEDGE_NAME,
  hedgeLotCutGate,
  hedgeLotCutGatesAll,
  loadHedgeStore,
  placeReactiveHedgeForBroker,
  type HedgeLotCutGate,
} from "@/lib/server/services/hedge-planner";
import { executeRetry } from "@/lib/server/services/retry-execution";
import { apiKindAmong, apiKindFor } from "@/lib/server/services/broker-api";
import { getSettings } from "@/lib/server/services/settings";
import { executionsBetween } from "@/lib/server/services/history";
import { marginFor, openLegs, type OpenLeg } from "@/lib/server/services/margin";

/**
 * Margin-rejection retry: detects strategies the broker's RMS rejected for margin, works
 * out the largest multiplier that fits, and - when auto retry is on and the watcher asks
 * for it - re-activates them at that size on the XTS, Xstream and Firstock accounts.
 */

export const MARGIN_BUFFER = 0.95; // a retry that still overshoots is rejected and re-sized smaller

const AUTO_RETRY_KINDS = new Set<BrokerKind>(["xts", "fivepaisa", "firstock", "firstock2"]);
const AUTO_RETRY_WINDOW_MS = 10 * 60_000; // after the rejection
const AUTO_RETRY_MIN_BEFORE_EXIT_MS = 15 * 60_000;
// Per broker per day, including retries of retries; each is smaller than the one rejected, so this ends at 1 lot anyway.
const AUTO_RETRY_MAX_PER_STRATEGY = 8;
const DEPLOY_CLOSE_MINUTES = 15 * 60 + 40;
const SAME_ENTRY_GRACE_MS = 60_000;
const SEEN_KEY = "margin_scanned_v2"; // executions already checked and found without a margin rejection
const LIVE_RECHECK_MS = 60_000;

// 5paisa Xstream: "[SENSEX26OCT74000PE]Order Rejected/Cancelled: order rejected by rms as margin required is rs727965.38, while available margin is rs272312.89"
// Available can be negative ("... available margin is rs-349674.44") when sibling legs were sent together.
const REJECTION_XSTREAM = /^\[([^\]]+)\]Order Rejected\/Cancelled: .*margin required is rs\s*([\d.]+),? while available margin is rs\s*(-?[\d.]+)/i;
// Firstock: "[SENSEX26N0579300PE]Order Rejected/Cancelled: red:margin shortfall:inr 148416.52 available:inr 4703902.01 for c-..."
const REJECTION_FIRSTOCK = /^\[([^\]]+)\]Order Rejected\/Cancelled: .*margin shortfall:\s*inr\s*([\d.]+)\s*available:\s*inr\s*([\d.]+)/i;
// 5paisa XTS: "[NIFTY26N0323000CE]Order Rejected/Cancelled: OEMS:RMS : Margin Exceeds :  - Set Limit:[6846080.22] Total Required
// Margin:[7034205.1] Available Margin[50417.32] Margin Shortfall[188124.88] for entity ..." - "Total Required" is the whole
// account's requirement, so this order alone needed shortfall + available.
const REJECTION_XTS = /^\[([^\]]+)\]Order Rejected\/Cancelled: .*Margin Exceeds.*Available Margin\s*\[([\d.]+)\].*Margin Shortfall\s*\[([\d.]+)\]/i;
const ANY_MARGIN_REJECTION = /Order Rejected.*margin/i;

/** Statuses a margin-rejected execution ends in: Error, or SquaredOff when "Auto Sq Off on Margin Error" ran. */
const SCANNED_STATUSES = new Set(["StrategyStatus.Error", "StrategyStatus.SquaredOff", "StrategyStatus.Stopped"]);

function parseRejection(message: string): { symbol: string; required: number; available: number } | null {
  const x = REJECTION_XSTREAM.exec(message);
  if (x) return { symbol: x[1], required: Number(x[2]), available: Math.max(0, Number(x[3])) };
  const t = REJECTION_XTS.exec(message);
  if (t) return { symbol: t[1], required: Number(t[3]) + Number(t[2]), available: Number(t[2]) };
  // Firstock's "available" is the account's whole margin limit, not what was free, so the message doesn't say
  // what this order alone needed: size from live free margin and the calculator instead.
  const f = REJECTION_FIRSTOCK.exec(message);
  if (f) return { symbol: f[1], required: 0, available: 0 };
  return null;
}

const warnedFormats = new Set<string>();

export interface IncidentLeg {
  symbol: string;
  option: string;
  strike: number;
  side: "BUY" | "SELL";
  qty: number;
  state: "filled" | "rejected" | "not filled";
  exited: boolean;
  openNow: boolean;
  brokerQty: number | null; // net quantity the broker's API reports for this contract (all strategies combined)
  othersQty?: number; // of that, what the account's other AlgoTest executions hold open right now
}

export interface SizingCheck {
  multiplier: number;
  incremental: number; // extra margin these lots need on top of what was already open
  fits: boolean;
}

export interface MarginIncident {
  executionId: string;
  date: string;
  rejectedAt: string; // "HH:mm:ss" IST
  name: string;
  strategy: string;
  strategyId: string;
  brokerId: string;
  brokerAlias: string;
  ticker: string;
  status: string;
  multiplier: number;
  brokerRequired: number;
  brokerAvailable: number; // as quoted in the rejection message
  liveFunds: AccountFunds | null; // live free margin when it's today's incident (broker API, else AlgoTest's broker query)
  liveFundsError: string | null;
  autoSquareOff: { enabled: boolean | null; attempted: boolean };
  legs: IncidentLeg[];
  partialFill: boolean; // some legs filled while others were rejected
  openNakedLegs: number; // of those filled legs, how many are still open right now
  sizing: {
    basis: FundsSource | "rejection-message";
    budget: number;
    brokerScaled: number; // multiplier scaled by the broker's own required/available figures
    checks: SizingCheck[];
    calcFit: number; // largest multiplier that fits per AlgoTest's margin calculator
    error: string | null;
  };
  proposedMultiplier: number;
  decision:
    | "retry"
    | "blocked-hedge-first"
    | "blocked-open-legs"
    | "strategy-exited"
    | "still-running"
    | "nothing-fits"
    | "sizing-failed";
  reason: string;
  manualRetry: { executionId: string; name: string; multiplier: number | null; createdAt: string; status: string } | null;
  autoRetry?: AutoRetry | null;
  dryRunActions: string[];
  /** Reactive capacity ladder trail (reject → gate → hedge/early-close → retry/cut). */
  capacityTrail?: CapacityTrailStep[];
}

/** One step on a margin-reject incident (Retries journal). */
export interface CapacityTrailStep {
  at: string;
  step: "reject" | "gate" | "hedge-log" | "early-close-log" | "refresh" | "retry" | "cut";
  detail: string;
  freeBefore?: number | null;
  freeAfter?: number | null;
  released?: number | null;
  lots?: number | null;
}

export interface AutoRetry {
  at: string; // ISO
  lots: number;
  ok: boolean;
  error: string | null;
}

interface IncidentStore {
  scannedAt: string;
  incidents: Record<string, MarginIncident>;
}

const storeKey = (date: string) => `margin_incidents:${date}`;

export function loadIncidents(date: string): IncidentStore | null {
  return kvGet<IncidentStore>(storeKey(date)) ?? null;
}

function rejectionOf(info: ExecutionInfo) {
  for (const n of info.notifications ?? []) {
    const m = parseRejection(n.message);
    if (m) {
      return {
        ...m,
        unparsed: false,
        at: n.timestamp,
        autoSqOffAttempted: info.notifications.some((x) => /attempting auto square off/i.test(x.message)),
      };
    }
  }
  // Still a margin rejection: without the broker's figures it is sized from live margin and the calculator alone.
  const unknown = info.notifications?.find((n) => ANY_MARGIN_REJECTION.test(n.message));
  if (!unknown) return null;
  if (!warnedFormats.has(info._id)) {
    warnedFormats.add(info._id);
    console.warn(`[margin-retry] unrecognised margin rejection format (${info.broker_type}): ${unknown.message}`);
  }
  return {
    symbol: /^\[([^\]]+)\]/.exec(unknown.message)?.[1] ?? "",
    required: 0,
    available: 0,
    unparsed: true,
    at: unknown.timestamp,
    autoSqOffAttempted: info.notifications.some((x) => /attempting auto square off/i.test(x.message)),
  };
}

/**
 * Broker margin per lot of the whole strategy, from its own rejection messages. Each leg goes
 * to the broker as a separate order (waiting legs as pending orders that block margin straight
 * away), so the RMS charges every leg as if naked: the legs add up, with no hedge benefit.
 * Sell legs without a message of their own are charged like the costliest leg that has one.
 */
function brokerPerLot(info: ExecutionInfo, multiplier: number): number {
  const perLot = new Map<string, number>();
  for (const n of info.notifications ?? []) {
    const r = parseRejection(n.message);
    if (r && !perLot.has(r.symbol)) perLot.set(r.symbol, r.required / multiplier);
  }
  const costliest = Math.max(0, ...perLot.values());
  // Armed re-entry legs repeat a contract that is only entered after the first one exits.
  const contracts = new Map(info.legs.map((l) => [l.symbol, l]));
  return [...contracts.values()].reduce((sum, l) => sum + (perLot.get(l.symbol) ?? (legSign(l) === -1 ? costliest : 0)), 0);
}

/**
 * A rejection doesn't always end the strategy: a wait-and-trade leg can enter later and the
 * strategy then exits on its own SL/target/trail rule. Retrying that would trade it twice.
 */
function carriedOnAfter(info: ExecutionInfo, rejectedAt: string): string | null {
  const rejectedMs = istToMs(rejectedAt);
  const ownExit = info.notifications.find((n) => /^Squaring off due to/i.test(n.message) && istToMs(n.timestamp) >= rejectedMs);
  if (ownExit) return `${ownExit.message.replace(/\.?\s*Current PnL.*$/i, "")} at ${ownExit.timestamp.slice(11, 19)}`;
  // Legs sent together can fill a few ms after their sibling's rejection; only a later entry counts.
  const later = info.legs.find((l) => filled(l.entry_trade) && istToMs(l.entry_trade.traded_timestamp) > rejectedMs + SAME_ENTRY_GRACE_MS);
  if (later) return `${later.option} ${later.strike} entered at ${later.entry_trade!.traded_timestamp.slice(11, 19)}`;
  return null;
}

/** Broker-reported net quantity per leg's contract; nulls when the broker API isn't reachable. */
async function brokerQtys(info: ExecutionInfo): Promise<(number | null)[]> {
  const kind = await apiKindFor({ _id: info.broker, broker: info.broker_type });
  const positions = kind ? await brokerPositions(kind).catch(() => null) : null;
  return info.legs.map((l) => {
    if (!positions) return null;
    const contract = contractKey(info.ticker, l.expiry_date, l.option, l.strike);
    return positions.filter((p) => p.token === l.token || p.contract === contract).reduce((s, p) => s + p.netQty, 0);
  });
}

/** Net quantity per leg's contract that the account's other executions hold open now. */
function othersQtys(info: ExecutionInfo, dayExecutions: Execution[]): number[] {
  const others = dayExecutions.filter((e) => e.broker === info.broker && e._id !== info._id);
  return info.legs.map((l) => {
    const contract = contractKey(info.ticker, l.expiry_date, l.option, l.strike);
    return others
      .flatMap((e) => e.legs.filter((o) => o.token === l.token || contractKey(e.ticker, o.expiry_date, o.option, o.strike) === contract))
      .filter((o) => isLegOpen(o))
      .reduce((s, o) => s + legSign(o) * o.entry_trade!.quantity, 0);
  });
}

async function liveFundsOf(broker: AlgoBroker | undefined): Promise<{ funds: MarginIncident["liveFunds"]; error: string | null }> {
  if (!broker) return { funds: null, error: "Broker not found in AlgoTest" };
  const { funds, brokerApiError } = await accountFunds(broker);
  return { funds, error: funds ? null : brokerApiError };
}

/**
 * A filled leg is still open if AlgoTest says so, or the broker holds that contract on the same side
 * beyond what the account's other strategies hold.
 */
function legStillOpen(l: IncidentLeg): boolean {
  if (l.state !== "filled") return false;
  const unexplained = l.brokerQty === null ? 0 : l.brokerQty - (l.othersQty ?? 0);
  return l.openNow || (unexplained !== 0 && Math.sign(unexplained) === (l.side === "SELL" ? -1 : 1));
}

function scaledLeg(leg: ExecutionLeg, lots: number, lotMultiplier: number): ExecutionLeg {
  const perUnit = leg.quantity / lotMultiplier;
  return { ...leg, quantity: Math.round(perUnit * lots), entry_trade: null, exit_trade: null };
}

/**
 * Largest multiplier below the failed one whose extra margin fits in MARGIN_BUFFER of
 * what the broker said was available. Each leg alone is checked as well as the full
 * set, because legs are sent as separate orders and the first one gets no hedge benefit.
 */
async function size(info: ExecutionInfo, existing: OpenLeg[], multiplier: number, available: number, date: string) {
  const budget = available * MARGIN_BUFFER;
  const base = (await marginFor(existing, date)).total;
  const checks: SizingCheck[] = [];
  let calcFit = 0;
  for (let m = multiplier - 1; m >= 1; m--) {
    const legs = info.legs.map((leg) => ({ ticker: info.ticker, leg: scaledLeg(leg, m, multiplier) }));
    const sets = [legs, ...(legs.length > 1 ? legs.map((l) => [l]) : [])];
    const totals = await Promise.all(sets.map((s) => marginFor([...existing, ...s], date)));
    const incremental = Math.max(...totals.map((t) => t.total)) - base;
    const fits = incremental <= budget;
    checks.push({ multiplier: m, incremental, fits });
    if (fits) {
      calcFit = m;
      break;
    }
  }
  return { budget, checks, calcFit };
}

async function buildIncident(
  info: ExecutionInfo,
  rejection: NonNullable<ReturnType<typeof rejectionOf>>,
  dayExecutions: Execution[],
  brokerById: Map<string, AlgoBroker>,
  lotCutGates?: Map<string, HedgeLotCutGate>,
): Promise<MarginIncident> {
  const date = info.creation_ts.slice(0, 10);
  const multiplier = info.config?.ExecutionConfig?.LotMultiplier ?? Math.max(1, Math.round((info.legs[0]?.quantity ?? 0) / (info.legs[0]?.lot_size || 1)));
  const rejectedMs = istToMs(rejection.at);
  const isToday = date === istDate();
  const [qtys, live] = isToday
    ? await Promise.all([brokerQtys(info), liveFundsOf(brokerById.get(info.broker))])
    : [info.legs.map(() => null), { funds: null, error: null }];
  const others = othersQtys(info, dayExecutions);

  const legs: IncidentLeg[] = info.legs.map((l, i) => ({
    symbol: l.symbol,
    option: l.option,
    strike: l.strike,
    side: legSign(l) === -1 ? "SELL" : "BUY",
    qty: l.quantity,
    state: filled(l.entry_trade)
      ? "filled"
      : info.notifications.some((n) => n.message.startsWith(`[${l.symbol}]`) && /rejected/i.test(n.message))
        ? "rejected"
        : "not filled",
    exited: filled(l.exit_trade),
    openNow: isLegOpen(l),
    brokerQty: qtys[i],
    othersQty: others[i],
  }));
  const partialFill = legs.some((l) => l.state === "filled") && legs.some((l) => l.state !== "filled");
  const running = info.status === "StrategyStatus.Live";
  // While AlgoTest still runs the strategy its filled legs keep their SL/exit, so they aren't naked yet.
  const openNakedLegs = running ? 0 : legs.filter(legStillOpen).length;

  const sameBroker = dayExecutions.filter((e) => e.broker === info.broker && e._id !== info._id);
  const existing = openLegs(sameBroker, rejectedMs - 1);

  // The broker's live figure already reflects anything squared off after the rejection.
  const basis = live.funds?.source ?? "rejection-message";
  const available = live.funds?.available ?? rejection.available;
  const perLot = brokerPerLot(info, multiplier);
  // No broker figures (unrecognised message): leave the size to the calculator, or to nothing if that fails too.
  const brokerScaled = perLot > 0 ? Math.min(multiplier - 1, Math.floor((MARGIN_BUFFER * available) / perLot)) : multiplier - 1;
  let sizing: MarginIncident["sizing"];
  try {
    const s = await size(info, existing, multiplier, available, date);
    sizing = { ...s, basis, brokerScaled, error: null };
  } catch (err) {
    sizing = { basis, budget: available * MARGIN_BUFFER, brokerScaled, checks: [], calcFit: 0, error: err instanceof Error ? err.message : String(err) };
  }
  if (sizing.error && perLot <= 0) sizing.brokerScaled = 0;
  // The calculator checks each leg alone and all together, as the broker sees them; the message-based figure charges
  // every leg as naked and leaves margin unused, so it only sizes the retry when the calculator fails.
  const proposedMultiplier = sizing.error ? Math.max(0, sizing.brokerScaled) : Math.max(0, sizing.calcFit);

  const later = dayExecutions
    .filter((e) => e.broker === info.broker && strategyKey(e.name) === strategyKey(info.name) && e._id !== info._id && istToMs(e.creation_ts) > rejectedMs)
    .sort((a, b) => a.creation_ts.localeCompare(b.creation_ts))[0];
  let manualRetry: MarginIncident["manualRetry"] = null;
  if (later) {
    const laterInfo = await getExecutionInfo(later._id).catch(() => null);
    manualRetry = {
      executionId: later._id,
      name: later.name,
      multiplier: laterInfo?.config?.ExecutionConfig?.LotMultiplier ?? null,
      createdAt: later.creation_ts.slice(11, 19),
      status: later.status.replace("StrategyStatus.", ""),
    };
  }

  const alias = brokerById.get(info.broker)?.alias ?? info.broker_type.replace("Broker.", "");
  const unexited = legs.filter((l) => l.state === "filled" && !l.exited).length;
  const brokerOpen = legs.filter((l) => l.state === "filled" && l.exited && legStillOpen(l)).length;
  const carriedOn = carriedOnAfter(info, rejection.at);
  let decision: MarginIncident["decision"];
  let reason: string;
  if (carriedOn) {
    decision = "strategy-exited";
    reason = `The strategy kept running after the rejection (${carriedOn}) - a retry would trade it a second time.`;
  } else if (running) {
    const waiting = legs.filter((l) => l.state !== "filled").length;
    const holding = legs.filter((l) => l.state === "filled" && !l.exited).length;
    decision = "still-running";
    reason = `AlgoTest is still running the strategy (${holding} leg(s) open, ${waiting} not entered) - a retry would trade it a second time. If it stops without re-entering the rejected leg, this is re-checked for a retry.`;
  } else if (unexited > 0 || brokerOpen > 0) {
    decision = "blocked-open-legs";
    reason =
      unexited > 0
        ? `${unexited} leg(s) filled before the rejection were never squared off${rejection.autoSqOffAttempted ? "" : " (AlgoTest didn't attempt its auto square-off)"} - retrying the whole strategy would double them. Square them off first.`
        : `AlgoTest shows the filled leg(s) exited, but the broker still holds ${brokerOpen} of those contracts on the same side - check the broker before retrying.`;
  } else if (rejection.unparsed && !live.funds) {
    decision = "sizing-failed";
    reason = `The rejection message format isn't recognised and live margin isn't available (${live.error ?? "no funds"}), so there's nothing to size a retry from.`;
  } else if (sizing.error && sizing.brokerScaled < 1) {
    decision = "sizing-failed";
    reason = `Margin calculator failed (${sizing.error}) and the broker's own figures leave no room for even 1 lot.`;
  } else if (proposedMultiplier < 1) {
    decision = "nothing-fits";
    reason =
      available <= 0
        ? `The account has no free margin (₹${Math.round(-available).toLocaleString("en-IN")} short across all positions).`
        : `Even 1 lot needs more than ${Math.round(MARGIN_BUFFER * 100)}% of the ₹${Math.round(available).toLocaleString("en-IN")} the broker has available.`;
  } else {
    decision = "retry";
    const basisText = { "broker-api": "live from the broker API", algotest: "live via AlgoTest's broker query", "rejection-message": "as quoted in the rejection" }[basis];
    reason = `Multiplier ${multiplier} → ${proposedMultiplier} fits ${Math.round(MARGIN_BUFFER * 100)}% of available margin (${basisText}).`;
  }

  const capacityTrail: CapacityTrailStep[] = [
    {
      at: rejection.at,
      step: "reject",
      detail: `Broker margin reject at ${multiplier} lots` + (rejection.unparsed ? " (unparsed message)" : ` · required ₹${Math.round(rejection.required).toLocaleString("en-IN")}`),
      lots: multiplier,
      freeBefore: rejection.available || null,
    },
  ];

  // Capacity ladder: never shrink while hedges or early-close can still free margin.
  // Prefer full-lot retry once capacity actions make the original size fit.
  if ((decision === "retry" || decision === "nothing-fits") && proposedMultiplier < multiplier) {
    const gate =
      lotCutGates?.get(info.broker) ??
      (await hedgeLotCutGate(info.broker, { brokers: [...brokerById.values()], executions: dayExecutions }));
    capacityTrail.push({
      at: new Date().toISOString(),
      step: "gate",
      detail: gate.reason + (gate.allowLotCut ? " — lot cut allowed" : " — hedge/early-close first; hold full size"),
      lots: proposedMultiplier,
    });
    appendHedgeJournalToTrail(capacityTrail, info.broker, rejection.at);
    if (!gate.allowLotCut) {
      decision = "blocked-hedge-first";
      reason =
        `${gate.reason} — place hedges (and early-close if needed), refresh margin, then retry at full ${multiplier} lots` +
        (proposedMultiplier < 1 ? ` (even 1 lot does not fit yet).` : ` (would otherwise cut ${multiplier} → ${proposedMultiplier}).`);
    } else {
      capacityTrail.push({
        at: new Date().toISOString(),
        step: "cut",
        detail: `Lot cut ${multiplier} → ${proposedMultiplier} after hedge/early-close exhausted`,
        lots: proposedMultiplier,
        freeAfter: live.funds?.available ?? null,
      });
      if (decision === "retry") {
        reason = `Multiplier ${multiplier} → ${proposedMultiplier} after capacity ladder exhausted (${gate.reason}).`;
      }
    }
  } else if (decision === "retry" && proposedMultiplier >= multiplier) {
    appendHedgeJournalToTrail(capacityTrail, info.broker, rejection.at);
    capacityTrail.push({
      at: new Date().toISOString(),
      step: "retry",
      detail: `Full size ${multiplier} lots fits after margin refresh`,
      lots: multiplier,
      freeAfter: live.funds?.available ?? null,
    });
    reason = `Full multiplier ${multiplier} fits ${Math.round(MARGIN_BUFFER * 100)}% of available margin — retry without cutting.`;
  }

  if (rejection.unparsed) reason += " The broker's rejection message wasn't in a known format, so it was sized from live margin and the calculator.";

  const dryRunActions =
    decision === "retry"
      ? [
          `Edit Execution: POST /strategy_execution_config/${info.strategy_id} with Multiplier ${proposedMultiplier} (was ${multiplier}), everything else unchanged`,
          `Activate "${strategyKey(info.name)}" on ${alias} only - fires immediately since the entry time has passed`,
        ]
      : [];

  return {
    executionId: info._id,
    date,
    rejectedAt: rejection.at.slice(11, 19),
    name: info.name,
    strategy: strategyKey(info.name),
    strategyId: info.strategy_id,
    brokerId: info.broker,
    brokerAlias: alias,
    ticker: info.ticker,
    status: info.status.replace("StrategyStatus.", ""),
    multiplier,
    brokerRequired: rejection.required,
    brokerAvailable: rejection.available,
    liveFunds: live.funds,
    liveFundsError: live.error,
    autoSquareOff: { enabled: info.config?.ExecutionConfig?.MarginAutoSquareOff ?? null, attempted: rejection.autoSqOffAttempted },
    legs,
    partialFill,
    openNakedLegs,
    sizing,
    proposedMultiplier,
    decision,
    reason,
    manualRetry,
    dryRunActions,
    capacityTrail,
  };
}

/** Copy recent Hedges capacity-log rows (hedge / early-close with released ₹) onto the incident trail. */
function appendHedgeJournalToTrail(trail: CapacityTrailStep[], brokerId: string, rejectionAt: string) {
  const acc = loadHedgeStore().accounts[brokerId];
  if (!acc?.capacityLog?.length) return;
  const rejectMs = Date.parse(rejectionAt) || 0;
  const seen = new Set(trail.filter((t) => t.step === "hedge-log" || t.step === "early-close-log").map((t) => t.detail));
  for (const row of acc.capacityLog) {
    if (row.step !== "hedge" && row.step !== "early-close") continue;
    const atMs = Date.parse(row.at);
    if (rejectMs && atMs + 60_000 < rejectMs) continue; // only actions around/after this reject (±1m slack before)
    const detail =
      row.step === "hedge"
        ? `Hedge: ${row.detail}` + (row.released != null ? ` · released ${rupeesTrail(row.released)}` : "")
        : `Early close: ${row.detail}` + (row.released != null ? ` · ~${rupeesTrail(row.released)}` : "");
    if (seen.has(detail)) continue;
    seen.add(detail);
    trail.push({
      at: row.at,
      step: row.step === "hedge" ? "hedge-log" : "early-close-log",
      detail,
      freeBefore: row.freeBefore ?? null,
      freeAfter: row.freeAfter ?? null,
      released: row.released ?? null,
      lots: row.lots ?? null,
    });
  }
}

function rupeesTrail(n: number) {
  return `₹${Math.round(n).toLocaleString("en-IN")}`;
}

function mergeCapacityTrail(prev: CapacityTrailStep[] | undefined, next: CapacityTrailStep[] | undefined): CapacityTrailStep[] {
  const out = [...(prev ?? [])];
  const seen = new Set(out.map((t) => `${t.step}|${t.detail}`));
  for (const t of next ?? []) {
    const k = `${t.step}|${t.detail}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out.slice(-40);
}

/**
 * Finds margin rejections among `date`'s errored executions. Sizing is computed once per
 * incident; open-leg state and manual retries are refreshed on every scan.
 */
export function scanMarginIncidents(
  date = istDate(),
  force = false,
  opts: { autoRetry?: boolean } = {},
): Promise<IncidentStore & { newIncidents: MarginIncident[]; autoRetried: MarginIncident[] }> {
  // Scans read and write the whole day's store, so overlapping ones (watcher vs. page) would drop each
  // other's auto-retry records. Route handlers can load their own copy of this module, hence globalThis.
  const g = globalThis as { __marginScanChain?: Promise<unknown> };
  const run = (g.__marginScanChain ?? Promise.resolve()).catch(() => {}).then(() => scan(date, force, opts));
  g.__marginScanChain = run;
  return run;
}

async function scan(
  date: string,
  force: boolean,
  opts: { autoRetry?: boolean },
): Promise<IncidentStore & { newIncidents: MarginIncident[]; autoRetried: MarginIncident[] }> {
  const today = istDate();
  const [allExecutions, brokers] = await Promise.all([
    date === today ? getLiveExecutions() : executionsBetween(date, date).then((r) => r.executions),
    getBrokers(),
  ]);
  // Right after midnight AlgoTest's live list still holds the previous session's executions.
  const dayExecutions = allExecutions.filter((e) => e.creation_ts.slice(0, 10) === date);
  const brokerById = new Map(brokers.map((b) => [b._id, b]));
  // One gate snapshot for the whole scan — avoids N AlgoTest round-trips (was wedging the UI).
  const lotCutGates = date === today ? await hedgeLotCutGatesAll({ brokers, executions: dayExecutions }) : new Map<string, HedgeLotCutGate>();
  const store = (!force && loadIncidents(date)) || { scannedAt: "", incidents: {} };
  const seen = force ? [] : (kvGet<string[]>(`${SEEN_KEY}:${date}`) ?? []);
  const newIncidents: MarginIncident[] = [];

  // Running strategies can be rejected too (a leg AlgoTest re-arms, or one left out while the rest trade);
  // only those with legs still to enter can still be rejected, and they're checked at most once a minute.
  const g = globalThis as { __marginLiveChecked?: Map<string, number> };
  const liveChecked = (g.__marginLiveChecked ??= new Map());
  const nowMs = Date.now();
  const scanned = (x: Execution) =>
    SCANNED_STATUSES.has(x.status) ||
    !!store.incidents[x._id] ||
    (date === today &&
      x.status === "StrategyStatus.Live" &&
      istToMs(x.entry_time) <= nowMs &&
      (!x.legs.length || x.legs.some((l) => !filled(l.entry_trade))) &&
      nowMs - (liveChecked.get(x._id) ?? 0) >= LIVE_RECHECK_MS);

  // Hedge buys are placed and followed by the hedge planner.
  for (const e of dayExecutions.filter((x) => scanned(x) && !HEDGE_NAME.test(x.name))) {
    const known = store.incidents[e._id];
    if (!known && seen.includes(e._id)) continue;
    const info = await getExecutionInfo(e._id);
    const rejection = rejectionOf(info);
    const running = info.status === "StrategyStatus.Live";
    if (!rejection) {
      if (running) liveChecked.set(e._id, nowMs);
      // A margin rejection we can't parse yet is checked again on later scans, once the format is handled.
      else if (!info.notifications?.some((n) => ANY_MARGIN_REJECTION.test(n.message))) seen.push(e._id);
      continue;
    }
    if (known) {
      const fresh = info.legs.map((l) => isLegOpen(l));
      const qtys = date === today ? await brokerQtys(info) : null;
      const others = othersQtys(info, dayExecutions);
      known.legs.forEach((l, i) => {
        l.openNow = fresh[i] ?? false;
        if (qtys) l.brokerQty = qtys[i];
        l.othersQty = others[i];
      });
      known.openNakedLegs = running ? 0 : known.legs.filter(legStillOpen).length;
      const wasRunning = known.decision === "still-running";
      known.status = info.status.replace("StrategyStatus.", "");
      if (!known.manualRetry || wasRunning) {
        const refreshed = await buildIncident(info, rejection, dayExecutions, brokerById, lotCutGates);
        known.manualRetry = refreshed.manualRetry;
        // Re-evaluate while no successful retry yet: still-running → final verdict, and
        // blocked-hedge-first ↔ retry as hedge capacity fills or stops.
        if (wasRunning || !known.autoRetry?.ok) {
          const { decision, reason, sizing, proposedMultiplier, dryRunActions, liveFunds, liveFundsError, capacityTrail } = refreshed;
          Object.assign(known, { decision, reason, sizing, proposedMultiplier, dryRunActions, liveFunds, liveFundsError });
          known.capacityTrail = mergeCapacityTrail(known.capacityTrail, capacityTrail);
        }
      }
      continue;
    }
    const incident = await buildIncident(info, rejection, dayExecutions, brokerById, lotCutGates);
    store.incidents[e._id] = incident;
    newIncidents.push(incident);
  }

  // Reactive hedges: reject with capacity left → place a hedge batch before any lot cut / full retry.
  if (date === today && getSettings().hedgeMode === "live") {
    await placeReactiveHedgesForBlocked(store, lotCutGates);
  }

  const autoRetried = opts.autoRetry && date === today && getSettings().autoMarginRetry ? await autoRetry(store, brokerById) : [];

  store.scannedAt = new Date().toISOString();
  kvSet(storeKey(date), store);
  kvSet(`${SEEN_KEY}:${date}`, seen);
  return { ...store, newIncidents, autoRetried };
}

/** One reactive hedge batch per broker per scan for blocked-hedge-first incidents. */
async function placeReactiveHedgesForBlocked(store: IncidentStore, lotCutGates: Map<string, HedgeLotCutGate>) {
  const handled = new Set<string>();
  const blocked = Object.values(store.incidents)
    .filter((i) => i.decision === "blocked-hedge-first" && !i.autoRetry?.ok && !i.manualRetry)
    .sort((a, b) => a.rejectedAt.localeCompare(b.rejectedAt));
  for (const i of blocked) {
    if (handled.has(i.brokerId)) continue;
    const gate = lotCutGates.get(i.brokerId);
    if (gate && !gate.canPlaceMore) continue;
    handled.add(i.brokerId);
    const result = await placeReactiveHedgeForBroker(i.brokerId, {
      entry: i.rejectedAt.slice(0, 5),
      ticker: i.ticker,
      strategyName: i.name,
      lotsNeeded: i.multiplier,
    });
    i.capacityTrail = mergeCapacityTrail(i.capacityTrail, [
      {
        at: new Date().toISOString(),
        step: result.placed ? "hedge-log" : "gate",
        detail: result.placed
          ? `Reactive hedge: ${result.detail}`
          : `Reactive hedge not placed: ${result.detail}`,
        lots: result.lots ?? null,
      },
    ]);
    if (result.placed) {
      console.warn(`[margin-retry] reactive hedge on ${i.brokerAlias}: ${result.detail}`);
    }
  }
}

/**
 * At most one retry per broker per call, on the oldest pending incident, re-sized from
 * fresh executions and free margin - so two strategies rejected together don't both get
 * sized against the same free margin.
 */
async function autoRetry(store: IncidentStore, brokerById: Map<string, AlgoBroker>): Promise<MarginIncident[]> {
  const now = Date.now();
  const [h, m] = istMinute(now).slice(11).split(":").map(Number);
  if (h * 60 + m >= DEPLOY_CLOSE_MINUTES) return [];

  const countsKey = `auto_retries:${istDate()}`;
  const counts = kvGet<Record<string, number>>(countsKey) ?? {};
  const pending = Object.values(store.incidents)
    .filter((i) => !i.autoRetry && !i.manualRetry && now - istToMs(`${i.date} ${i.rejectedAt}`) < AUTO_RETRY_WINDOW_MS)
    .filter((i) => {
      const b = brokerById.get(i.brokerId);
      const kind = b ? apiKindAmong(b, [...brokerById.values()]) : null;
      return !!kind && AUTO_RETRY_KINDS.has(kind);
    })
    .sort((a, b) => a.rejectedAt.localeCompare(b.rejectedAt));

  const done: MarginIncident[] = [];
  const brokersHandled = new Set<string>();
  if (!pending.length) return done;
  const dayExecutions = (await getLiveExecutions()).filter((e) => e.creation_ts.slice(0, 10) === istDate());

  for (const old of pending) {
    if (brokersHandled.has(old.brokerId)) continue;
    const countKey = `${old.brokerId}|${old.strategy}`;
    if ((counts[countKey] ?? 0) >= AUTO_RETRY_MAX_PER_STRATEGY) {
      old.autoRetry = { at: new Date().toISOString(), lots: 0, ok: false, error: `Skipped: already auto-retried ${AUTO_RETRY_MAX_PER_STRATEGY} times today` };
      continue;
    }

    const info = await getExecutionInfo(old.executionId);
    const rejection = rejectionOf(info);
    if (!rejection) continue;
    const fresh = await buildIncident(info, rejection, dayExecutions, brokerById);
    fresh.autoRetry = null;
    store.incidents[old.executionId] = fresh;
    if (fresh.manualRetry) continue;
    if (istToMs(info.exit_time) - now < AUTO_RETRY_MIN_BEFORE_EXIT_MS) {
      fresh.autoRetry = { at: new Date().toISOString(), lots: 0, ok: false, error: "Skipped: too close to the strategy's exit time" };
      continue;
    }
    // Blocked (legs still being squared off) or nothing fits yet: look again next tick.
    if (fresh.decision !== "retry" || fresh.proposedMultiplier < 1) continue;

    brokersHandled.add(old.brokerId);
    counts[countKey] = (counts[countKey] ?? 0) + 1;
    kvSet(countsKey, counts);
    try {
      await executeRetry(info, fresh.proposedMultiplier);
      fresh.autoRetry = { at: new Date().toISOString(), lots: fresh.proposedMultiplier, ok: true, error: null };
      const full = fresh.proposedMultiplier >= fresh.multiplier;
      fresh.capacityTrail = mergeCapacityTrail(old.capacityTrail, fresh.capacityTrail);
      fresh.capacityTrail = mergeCapacityTrail(fresh.capacityTrail, [
        {
          at: fresh.autoRetry.at,
          step: full ? "retry" : "cut",
          detail: full
            ? `Auto-retried at full ${fresh.proposedMultiplier} lots`
            : `Auto-retried at reduced ${fresh.proposedMultiplier} lots (was ${fresh.multiplier})`,
          lots: fresh.proposedMultiplier,
          freeAfter: fresh.liveFunds?.available ?? null,
        },
      ]);
    } catch (err) {
      fresh.autoRetry = { at: new Date().toISOString(), lots: fresh.proposedMultiplier, ok: false, error: err instanceof Error ? err.message : String(err) };
      fresh.capacityTrail = mergeCapacityTrail(old.capacityTrail, fresh.capacityTrail);
    }
    done.push(fresh);
  }
  return done;
}
