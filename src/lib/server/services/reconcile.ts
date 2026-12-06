import "server-only";

import type { AlgoBroker, Execution } from "@/lib/algotest/types";
import { executionPnl, isLegOpen, legRealizedPnl, legSign, strategyKey } from "@/lib/analytics/positions";
import { addDays, istDate, isMarketHours } from "@/lib/analytics/time";
import { brokerPositions, kindFor, missingEnv, type BrokerKind } from "@/lib/server/brokers";
import { contractKey, type BrokerPosition } from "@/lib/server/brokers/types";
import { getBrokers, getLiveExecutions } from "@/lib/server/algotest/client";
import { kvGet, kvSet } from "@/lib/server/db";
import { openLegs } from "@/lib/server/services/margin";
import { executionsBetween } from "@/lib/server/services/history";
import { getMarks } from "@/lib/server/services/quotes";
import { apiKindAmong } from "@/lib/server/services/broker-api";
import { getSettings } from "@/lib/server/services/settings";

/**
 * Cross-checks the broker's own F&O net positions against the legs AlgoTest believes are
 * open. A difference means a leg AlgoTest lost track of (e.g. the surviving leg of a
 * margin-rejected strategy) or one the broker closed without AlgoTest knowing.
 */

// Fills land in AlgoTest and the broker's position book a few seconds apart.
const CONFIRM_AFTER_MS = 60_000;
// The strategies trade weekly expiries, so a week back covers anything still unexpired.
const CARRY_LOOKBACK_DAYS = 7;

export interface PositionMismatch {
  key: string;
  symbol: string;
  algotestQty: number;
  brokerQty: number;
  firstSeen: string;
  confirmed: boolean;
}

export type PositionStatus = "match" | "qty-differs" | "missing-at-broker" | "extra-at-broker" | "carried-over" | "closed";

/** A leg an earlier day's execution left open that nothing in AlgoTest manages any more. */
export interface CarryOver {
  key: string;
  symbol: string;
  qty: number;
  strategies: string[];
  openedOn: string; // IST date of the execution that opened it
  ltp: number | null;
  verified: boolean; // seen in the broker's own position book (false = AlgoTest history only)
}

export interface PositionRow {
  key: string;
  symbol: string;
  contract: string | null; // "NIFTY|2026-11-03|PE|22800"
  strategies: string[]; // AlgoTest strategies holding this contract open
  algotestQty: number;
  brokerQty: number;
  status: PositionStatus;
  ltp: number | null;
  brokerOpenPnl: number | null;
  brokerBookedPnl: number | null;
  firstSeen: string | null; // mismatches only
  confirmed: boolean;
}

export interface BrokerReconciliation {
  brokerId: string;
  alias: string;
  kind: BrokerKind | null;
  enabled: boolean; // broker API configured for this account
  checkedAt: string;
  error: string | null;
  brokerPositions: number;
  mismatches: PositionMismatch[];
  carryovers: CarryOver[];
  rows: PositionRow[];
  brokerPnl: { open: number; booked: number } | null;
}

interface Expected {
  qty: number;
  symbol: string;
  contract: string;
  strategies: Set<string>;
  openedOn: string;
}

function expectedFor(executions: Execution[]): Map<string, Expected> {
  const out = new Map<string, Expected>();
  for (const e of executions) {
    const openedOn = e.creation_ts.slice(0, 10);
    for (const leg of e.legs.filter((l) => isLegOpen(l))) {
      const qty = legSign(leg) * (leg.entry_trade?.quantity ?? leg.quantity);
      const cur = out.get(leg.token);
      if (cur) {
        cur.qty += qty;
        cur.strategies.add(strategyKey(e.name));
        if (openedOn < cur.openedOn) cur.openedOn = openedOn;
      } else {
        out.set(leg.token, {
          qty,
          symbol: leg.symbol,
          contract: contractKey(e.ticker, leg.expiry_date, leg.option, leg.strike),
          strategies: new Set([strategyKey(e.name)]),
          openedOn,
        });
      }
    }
  }
  return out;
}

function carriedFor(prior: Execution[]): Map<string, Expected> {
  return new Map([...expectedFor(prior)].filter(([, x]) => x.qty !== 0));
}

const ACK_KEY = "carryover_ack";

function ackedCarryovers(): Set<string> {
  const ack = kvGet<{ date: string; keys: string[] }>(ACK_KEY);
  return new Set(ack?.date === istDate() ? ack.keys : []);
}

/** Hides AlgoTest-only carry-overs the user has squared off by hand (for accounts the app can't check at the broker). */
export function acknowledgeCarryovers(brokerId: string, keys: string[]): void {
  const keep = [...ackedCarryovers()];
  kvSet(ACK_KEY, { date: istDate(), keys: [...new Set([...keep, ...keys.map((k) => `${brokerId}|${k}`)])] });
}

function unverifiedCarryovers(brokerId: string, carried: Map<string, Expected>): CarryOver[] {
  const acked = ackedCarryovers();
  return [...carried]
    .filter(([key]) => !acked.has(`${brokerId}|${key}`))
    .map(([key, c]) => ({
      key,
      symbol: c.symbol,
      qty: c.qty,
      strategies: [...c.strategies].sort(),
      openedOn: c.openedOn,
      ltp: null,
      verified: false,
    }));
}

/**
 * Executions from earlier days that still hold legs nobody is managing: not in today's
 * live list (where a running positional strategy would be), filled, never exited, unexpired.
 */
async function priorDayExecutions(live: Execution[]): Promise<Execution[]> {
  const today = istDate();
  const liveIds = new Set(live.map((e) => e._id));
  const { executions } = await executionsBetween(addDays(today, -CARRY_LOOKBACK_DAYS), addDays(today, -1));
  return executions.filter((e) => e.creation_ts.slice(0, 10) < today && !liveIds.has(e._id));
}

interface Actual {
  qty: number;
  symbol: string;
  contract: string | null;
  ltp: number | null;
  openPnl: number | null;
  bookedPnl: number | null;
}

const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));

const STATUS_ORDER: Record<PositionStatus, number> = {
  "carried-over": 0,
  "qty-differs": 1,
  "missing-at-broker": 2,
  "extra-at-broker": 3,
  match: 4,
  closed: 5,
};

const SEEN_KEY = "reconcile_seen";
const LATEST_KEY = "reconcile:latest";

export async function reconcile(executions: Execution[], brokers: AlgoBroker[], prior: Execution[] = []): Promise<BrokerReconciliation[]> {
  const seen = kvGet<Record<string, string>>(SEEN_KEY) ?? {};
  const stillSeen: Record<string, string> = {};
  const now = new Date();

  const results = await Promise.all(
    brokers.map(async (b): Promise<BrokerReconciliation> => {
      const kind = apiKindAmong(b, brokers);
      const enabled = !!kind && missingEnv(kind).length === 0;
      const base = { brokerId: b._id, alias: b.alias, kind, enabled, checkedAt: now.toISOString() };
      const carried = carriedFor(prior.filter((e) => e.broker === b._id));
      const empty = { brokerPositions: 0, mismatches: [], rows: [], brokerPnl: null, carryovers: unverifiedCarryovers(b._id, carried) };
      if (!kind) {
        const why = kindFor(b.broker) ? "The broker API credentials belong to another account at this broker" : "No broker API integration for this broker type";
        return { ...base, ...empty, error: why };
      }
      if (!enabled) return { ...base, ...empty, error: null };

      let positions: BrokerPosition[];
      try {
        positions = await brokerPositions(kind);
      } catch (err) {
        return { ...base, ...empty, error: err instanceof Error ? err.message : String(err) };
      }

      const expected = expectedFor(executions.filter((e) => e.broker === b._id));
      const tokenByContract = new Map([...carried, ...expected].map(([token, e]) => [e.contract, token]));
      const actual = new Map<string, Actual>();
      for (const p of positions) {
        const key =
          (p.token && (expected.has(p.token) || carried.has(p.token)) ? p.token : null) ??
          (p.contract ? tokenByContract.get(p.contract) : undefined) ??
          p.token ??
          p.contract ??
          p.symbol;
        const cur = actual.get(key);
        if (cur) {
          cur.qty += p.netQty;
          cur.openPnl = add(cur.openPnl, p.mtm);
          cur.bookedPnl = add(cur.bookedPnl, p.realized);
        } else {
          actual.set(key, { qty: p.netQty, symbol: p.symbol, contract: p.contract, ltp: p.ltp, openPnl: p.mtm, bookedPnl: p.realized });
        }
      }

      const mismatches: PositionMismatch[] = [];
      const carryovers: CarryOver[] = [];
      const rows: PositionRow[] = [];
      for (const key of new Set([...expected.keys(), ...actual.keys()])) {
        const exp = expected.get(key);
        const act = actual.get(key);
        const carry = carried.get(key);
        const algotestQty = exp?.qty ?? 0;
        const brokerQty = act?.qty ?? 0;
        const symbol = exp?.symbol ?? act?.symbol ?? key;
        let status: PositionStatus;
        let firstSeen: string | null = null;
        let confirmed = false;
        if (algotestQty === brokerQty) {
          status = brokerQty === 0 ? "closed" : "match";
        } else if (carry && algotestQty === 0 && Math.sign(brokerQty) === Math.sign(carry.qty)) {
          status = "carried-over";
          confirmed = true;
          carryovers.push({
            key,
            symbol: carry.symbol,
            qty: brokerQty,
            strategies: [...carry.strategies].sort(),
            openedOn: carry.openedOn,
            ltp: act?.ltp ?? null,
            verified: true,
          });
        } else {
          status = brokerQty === 0 ? "missing-at-broker" : algotestQty === 0 ? "extra-at-broker" : "qty-differs";
          const id = `${b._id}|${key}|${algotestQty}|${brokerQty}`;
          firstSeen = seen[id] ?? now.toISOString();
          stillSeen[id] = firstSeen;
          confirmed = now.getTime() - Date.parse(firstSeen) >= CONFIRM_AFTER_MS;
          mismatches.push({ key, symbol, algotestQty, brokerQty, firstSeen, confirmed });
        }
        rows.push({
          key,
          symbol,
          contract: exp?.contract ?? carry?.contract ?? act?.contract ?? null,
          strategies: [...(exp ?? (status === "carried-over" ? carry : undefined))?.strategies ?? []].sort(),
          algotestQty,
          brokerQty,
          status,
          ltp: act?.ltp ?? null,
          brokerOpenPnl: act?.openPnl ?? null,
          brokerBookedPnl: act?.bookedPnl ?? null,
          firstSeen,
          confirmed,
        });
      }
      rows.sort((x, y) => STATUS_ORDER[x.status] - STATUS_ORDER[y.status] || (x.contract ?? x.symbol).localeCompare(y.contract ?? y.symbol));

      return {
        ...base,
        error: null,
        brokerPositions: positions.filter((p) => p.netQty !== 0).length,
        mismatches,
        carryovers,
        rows,
        brokerPnl: {
          open: positions.reduce((s, p) => s + (p.mtm ?? 0), 0),
          booked: positions.reduce((s, p) => s + (p.realized ?? 0), 0),
        },
      };
    }),
  );

  kvSet(SEEN_KEY, stillSeen);
  kvSet(LATEST_KEY, results);
  return results;
}

export async function runReconciliation(): Promise<BrokerReconciliation[]> {
  const [executions, brokers] = await Promise.all([getLiveExecutions(), getBrokers()]);
  return reconcile(executions, brokers, await priorDayExecutions(executions));
}

export interface PositionsReport {
  checkedAt: string;
  marketOpen: boolean;
  accounts: (BrokerReconciliation & { algotestPnl: { total: number; booked: number } })[];
}

/** Fresh reconciliation plus AlgoTest's own P&L per account, for the positions page. */
export async function positionsReport(): Promise<PositionsReport> {
  const [executions, brokers] = await Promise.all([getLiveExecutions(), getBrokers()]);
  const prior = await priorDayExecutions(executions);
  const [results, marks] = await Promise.all([
    reconcile(executions, brokers, prior),
    getMarks(
      [...new Set(openLegs(executions).map((o) => o.leg.token))],
      [...new Set(executions.map((e) => e.ticker))],
      getSettings().priceSource,
      executions,
    ),
  ]);
  return {
    checkedAt: new Date().toISOString(),
    marketOpen: isMarketHours(),
    accounts: results.map((r) => {
      const mine = executions.filter((e) => e.broker === r.brokerId);
      return {
        ...r,
        algotestPnl: {
          total: mine.reduce((s, e) => s + executionPnl(e, marks.ltp), 0),
          booked: mine.reduce((s, e) => s + e.legs.reduce((t, l) => t + legRealizedPnl(l), 0), 0),
        },
      };
    }),
  };
}

export function latestReconciliation(): BrokerReconciliation[] {
  return kvGet<BrokerReconciliation[]>(LATEST_KEY) ?? [];
}
