import "server-only";

import type { Execution, ExecutionLeg, MarginCalcPosition } from "@/lib/algotest/types";
import { isLegOpen, legSign } from "@/lib/analytics/positions";
import { istDate, istMinute, istToMs } from "@/lib/analytics/time";
import { calculateMargin } from "@/lib/server/algotest/client";
import { kvGet, kvSet } from "@/lib/server/db";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-03 15:30:00" -> "03-Nov-26", the format AlgoTest's margin calculator expects. */
function calcExpiry(expiry: string): string {
  const [y, m, d] = expiry.slice(0, 10).split("-");
  return `${d}-${MONTHS[Number(m) - 1]}-${y.slice(2)}`;
}

export interface MarginBreakdown {
  total: number;
  span: number;
  exposure: number;
  longPremium: number;
}

const ZERO: MarginBreakdown = { total: 0, span: 0, exposure: 0, longPremium: 0 };

export interface OpenLeg {
  ticker: string;
  leg: ExecutionLeg;
}

export function openLegs(executions: Execution[], atMs?: number): OpenLeg[] {
  return executions.flatMap((e) => e.legs.filter((l) => isLegOpen(l, atMs)).map((leg) => ({ ticker: e.ticker, leg })));
}

function netPositions(legs: OpenLeg[]): MarginCalcPosition[] {
  const net = new Map<string, MarginCalcPosition>();
  for (const { ticker, leg } of legs) {
    const type = (leg.option === "CE" || leg.option === "PE" ? leg.option : "FUT") as MarginCalcPosition["InstrumentType"];
    const key = `${ticker}|${leg.expiry_date.slice(0, 10)}|${leg.strike}|${type}`;
    const qty = legSign(leg) * (leg.entry_trade?.quantity ?? leg.quantity);
    const existing = net.get(key);
    if (existing) existing.NetQty += qty;
    else net.set(key, { Ticker: ticker, Expiry: calcExpiry(leg.expiry_date), Strike: leg.strike, InstrumentType: type, NetQty: qty });
  }
  return [...net.values()].filter((p) => p.NetQty !== 0).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

const memo = new Map<string, MarginBreakdown>();

/** Margin AlgoTest would block for these open legs (SPAN + exposure, with hedge benefit). */
export async function marginFor(legs: OpenLeg[], today = istDate()): Promise<MarginBreakdown> {
  const positions = netPositions(legs);
  if (!positions.length) return ZERO;

  const longPremium = legs
    .filter(({ leg }) => legSign(leg) === 1 && leg.option !== "FUT")
    .reduce((s, { leg }) => s + (leg.entry_trade?.price ?? 0) * (leg.entry_trade?.quantity ?? 0), 0);
  if (positions.every((p) => p.NetQty > 0 && p.InstrumentType !== "FUT")) {
    return { total: longPremium, span: 0, exposure: 0, longPremium };
  }

  const expiryDay = legs.some(({ leg }) => leg.expiry_date.slice(0, 10) === today);
  const key = `${today}|${expiryDay}|${JSON.stringify(positions)}`;
  const cached = memo.get(key);
  if (cached) return cached;

  const r = await calculateMargin(positions, expiryDay);
  const result = { total: r.FinalSpan + r.FinalExposure, span: r.FinalSpan, exposure: r.FinalExposure, longPremium };
  memo.set(key, result);
  return result;
}

export interface UtilizationPoint {
  time: string; // "HH:mm" IST
  blocked: Record<string, number>; // broker id -> margin
}

/**
 * Rebuilds today's margin usage per broker at 5-minute steps from fill timestamps,
 * so the intraday curve exists even if this app wasn't running during the session.
 */
export async function utilizationTimeline(executions: Execution[], date = istDate()): Promise<UtilizationPoint[]> {
  const cacheKey = `utilization:${date}`;
  const cached = kvGet<{ upTo: string; points: UtilizationPoint[] }>(cacheKey);
  const nowMinute = istMinute();
  const end = date < nowMinute.slice(0, 10) ? `${date}T15:30` : nowMinute < `${date}T15:30` ? nowMinute : `${date}T15:30`;

  const points: UtilizationPoint[] = cached?.points.filter((p) => `${date}T${p.time}` <= (cached.upTo ?? "")) ?? [];
  const done = new Set(points.map((p) => p.time));
  const brokers = [...new Set(executions.map((e) => e.broker))];

  for (let mins = 9 * 60 + 15; mins <= 15 * 60 + 30; mins += 5) {
    const time = `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
    const at = `${date}T${time}`;
    if (at > end) break;
    if (done.has(time)) continue;
    const atMs = istToMs(`${date} ${time}:59`);
    const blocked: Record<string, number> = {};
    await Promise.all(
      brokers.map(async (b) => {
        const legs = openLegs(executions.filter((e) => e.broker === b), atMs);
        blocked[b] = (await marginFor(legs, date)).total;
      }),
    );
    points.push({ time, blocked });
  }
  points.sort((a, b) => a.time.localeCompare(b.time));
  // Slots in the past never change, so only the still-moving tail gets recomputed next time.
  const settledUpTo = date < nowMinute.slice(0, 10) ? `${date}T23:59` : istMinute(Date.now() - 10 * 60_000);
  kvSet(cacheKey, { upTo: settledUpTo, points });
  return points;
}
