import type { Execution, ExecutionNotification } from "@/lib/algotest/types";
import { legRealizedPnl, strategyKey } from "@/lib/analytics/positions";

/**
 * Strategy slippage = how much worse the final P&L was than the overall limit that
 * triggered square-off (Overall Stop Loss / Overall Target).
 *
 * Distinct from order slippage (fill vs trigger price per leg).
 * Positive = cost (e.g. OSL −9000 but realized −13283 → slip ≈ 4283).
 *
 *   strategySlip = limitPnl − actualPnl
 *   detectionOvershoot = limitPnl − triggerPnl   // MTM already past limit when AlgoTest fired
 *   exitVsMark = triggerPnl − actualPnl          // fills after the square-off decision
 */

const SQ_OFF_RE =
  /^Squaring off due to (.+?)\.\s*Current PnL=([-\d.]+)\.\s*(Overall Stop Loss|Overall Target|Stop Loss|Target)=([-\d.]+)/i;

export interface ParsedSquareOff {
  reason: string;
  limitLabel: string;
  limitPnl: number;
  triggerPnl: number;
  at: string;
  message: string;
}

export function parseSquareOffNotification(n: ExecutionNotification): ParsedSquareOff | null {
  const m = SQ_OFF_RE.exec(n.message.trim());
  if (!m) return null;
  return {
    reason: m[1].trim(),
    limitLabel: m[3],
    limitPnl: Number(m[4]),
    triggerPnl: Number(m[2]),
    at: n.timestamp,
    message: n.message,
  };
}

export function findSquareOff(notifications: ExecutionNotification[] | undefined): ParsedSquareOff | null {
  if (!notifications?.length) return null;
  for (let i = notifications.length - 1; i >= 0; i--) {
    const parsed = parseSquareOffNotification(notifications[i]!);
    if (parsed) return parsed;
  }
  return null;
}

export function executionRealizedPnl(e: Execution): number {
  return e.legs.reduce((s, l) => s + legRealizedPnl(l), 0);
}

export interface StrategyExit {
  executionId: string;
  date: string;
  brokerId: string;
  strategy: string;
  ticker: string;
  reason: string;
  limitLabel: string;
  limitPnl: number;
  triggerPnl: number;
  actualPnl: number;
  /** limit − actual; positive = cost beyond the configured stop/target. */
  strategySlip: number;
  /** limit − trigger MTM; how far past the limit when square-off was decided. */
  detectionOvershoot: number;
  /** trigger MTM − actual; fill path after the decision. */
  exitVsMark: number;
  at: string;
}

export function strategyExitFrom(
  e: Execution,
  parsed: ParsedSquareOff,
): StrategyExit {
  const actualPnl = executionRealizedPnl(e);
  return {
    executionId: e._id,
    date: e.creation_ts.slice(0, 10),
    brokerId: e.broker,
    strategy: strategyKey(e.name),
    ticker: e.ticker,
    reason: parsed.reason,
    limitLabel: parsed.limitLabel,
    limitPnl: parsed.limitPnl,
    triggerPnl: parsed.triggerPnl,
    actualPnl,
    strategySlip: parsed.limitPnl - actualPnl,
    detectionOvershoot: parsed.limitPnl - parsed.triggerPnl,
    exitVsMark: parsed.triggerPnl - actualPnl,
    at: parsed.at,
  };
}

export interface StrategySlipGroup {
  key: string;
  exits: number;
  strategySlip: number;
  detectionOvershoot: number;
  exitVsMark: number;
  limitPnl: number;
  actualPnl: number;
}

export function groupStrategySlip(
  exits: StrategyExit[],
  keyOf: (x: StrategyExit) => string,
): StrategySlipGroup[] {
  const map = new Map<string, StrategySlipGroup>();
  for (const x of exits) {
    const key = keyOf(x);
    const g = map.get(key) ?? {
      key,
      exits: 0,
      strategySlip: 0,
      detectionOvershoot: 0,
      exitVsMark: 0,
      limitPnl: 0,
      actualPnl: 0,
    };
    g.exits += 1;
    g.strategySlip += x.strategySlip;
    g.detectionOvershoot += x.detectionOvershoot;
    g.exitVsMark += x.exitVsMark;
    g.limitPnl += x.limitPnl;
    g.actualPnl += x.actualPnl;
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => b.strategySlip - a.strategySlip);
}
