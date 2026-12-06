import type { Execution, ExecutionLeg, TradeFill } from "@/lib/algotest/types";
import { istToMs } from "@/lib/analytics/time";

export function legSign(leg: ExecutionLeg): 1 | -1 {
  return leg.position === "PositionType.Sell" ? -1 : 1;
}

/** "NE_CASR_V2_e88c_dte0_1010 (3)" -> "NE_CASR_V2_e88c_dte0_1010": each redeploy appends " (n)". */
export function strategyKey(name: string): string {
  return name.replace(/\s*\(\d+\)\s*$/, "");
}

/**
 * Rejected/cancelled orders still leave a trade object behind (price 0, quantity 0,
 * no traded_timestamp), so presence alone doesn't mean the order filled.
 */
export function filled(t: TradeFill | null | undefined): t is TradeFill {
  return !!t && t.price > 0 && t.quantity > 0 && !!t.traded_timestamp;
}

/**
 * Whether the leg holds a position at `atMs` (defaults to now). Legs of errored
 * strategies stay open here until expiry - AlgoTest stops managing them, but the
 * broker position is real until someone squares it off.
 */
export function isLegOpen(leg: ExecutionLeg, atMs = Date.now()): boolean {
  if (!filled(leg.entry_trade) || istToMs(leg.entry_trade.traded_timestamp) > atMs) return false;
  if (atMs >= istToMs(leg.expiry_date)) return false;
  return !filled(leg.exit_trade) || istToMs(leg.exit_trade.traded_timestamp) > atMs;
}

export function legRealizedPnl(leg: ExecutionLeg): number {
  if (!filled(leg.entry_trade) || !filled(leg.exit_trade)) return 0;
  return legSign(leg) * (leg.exit_trade.price - leg.entry_trade.price) * leg.entry_trade.quantity;
}

export function legMtm(leg: ExecutionLeg, ltp: number | null | undefined): number {
  if (!filled(leg.entry_trade)) return 0;
  if (filled(leg.exit_trade)) return legRealizedPnl(leg);
  const mark = ltp ?? leg.last_saw_price ?? leg.entry_trade.price;
  return legSign(leg) * (mark - leg.entry_trade.price) * leg.entry_trade.quantity;
}

export function executionPnl(e: Execution, ltps?: Map<string, number>): number {
  return e.legs.reduce((sum, leg) => sum + legMtm(leg, ltps?.get(leg.token)), 0);
}

/** Filled legs left without a filled exit on a strategy AlgoTest has stopped managing. */
export function orphanLegs(e: Execution): ExecutionLeg[] {
  if (e.status !== "StrategyStatus.Error" && e.status !== "StrategyStatus.Stopped") return [];
  return e.legs.filter((l) => filled(l.entry_trade) && !filled(l.exit_trade));
}
