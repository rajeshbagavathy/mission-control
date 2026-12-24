import "server-only";

import type { Execution } from "@/lib/algotest/types";
import { filled, isLegOpen, legSign } from "@/lib/analytics/positions";
import { istMinute } from "@/lib/analytics/time";

/**
 * Open strategies worth closing early to make room for an entry that won't fit: those exiting
 * soon after it anyway, and those that have already captured most of the premium they sold.
 * Non-expiry days use a 60% capture bar; expiry days stay at 80%.
 * Planning only - the hedge planner does the closing.
 */

export const NEAR_EXIT_MS = 15 * 60_000;
export const CAPTURED_MIN = 0.8;
export const CAPTURED_MIN_NON_EXPIRY = 0.6;

/** Capture bar for the day: 60% when the account trades no expiry, otherwise 80%. */
export function capturedMin(expiryDay: boolean | null): number {
  return expiryDay === false ? CAPTURED_MIN_NON_EXPIRY : CAPTURED_MIN;
}

/** Short label for logs and the Hedges page, e.g. "non-expiry day, 60% bar". */
export function captureBarLabel(expiryDay: boolean | null): string {
  if (expiryDay === false) return "non-expiry day, 60% bar";
  if (expiryDay === true) return "expiry day, 80% bar";
  return "80% bar";
}

export interface CloseCandidate {
  executionId: string;
  name: string;
  lots: number;
  exit: string; // "HH:mm", scheduled
  reason: "near-exit" | "captured";
  collected: number; // ₹ premium the open sell legs were sold for
  remaining: number; // ₹ to buy them back at the last seen price
  captured: number | null; // 0..1 of `collected`
  capturedMin: number; // 0.6 on a non-expiry day, else 0.8
  why: string; // why this strategy qualifies, for the journal and Hedges page
  frees: number; // ₹ margin expected back
}

export interface EarlyClosePlan {
  entry: string; // "HH:mm" of the entry that won't fit
  shortfall: number; // ₹ beyond the usable share of free margin
  candidates: CloseCandidate[]; // every strategy that qualifies, best first
  picked: string[]; // execution ids to close, fewest that cover the shortfall
  frees: number; // ₹ the picked ones free
  note: string;
  expiryDay: boolean | null;
  capturedMin: number;
  closedAt?: string | null; // ISO, when the picked ones were squared off (once per entry)
  closed?: string[]; // execution ids squared off
  closeError?: string | null;
}

/** Why this candidate was picked, including the day's capture bar. */
export function closeCandidateWhy(c: Pick<CloseCandidate, "reason" | "exit" | "captured" | "capturedMin" | "remaining">, expiryDay: boolean | null): string {
  if (c.reason === "near-exit") {
    return `exits at ${c.exit} anyway, within 15 minutes of the short entry`;
  }
  const pct = Math.round((c.captured ?? 0) * 100);
  const bar = Math.round(c.capturedMin * 100);
  return `${pct}% of premium captured, which meets the ${captureBarLabel(expiryDay)} (${bar}% needed)`;
}

/** One early-close decision, kept for the day's review. */
export interface EarlyCloseDecision {
  at: string; // ISO
  entry: string; // "HH:mm"
  action: "suggested" | "no-candidates" | "closed" | "failed" | "nothing-closed";
  shortfall: number;
  frees: number;
  strategies: { name: string; lots: number; reason: string }[]; // the picked ones
  note: string;
  error: string | null;
}

export interface OpenStrategy {
  id: string;
  name: string;
  lots: number;
  exitMs: number;
}

const hhmm = (ms: number) => istMinute(ms).slice(11);

export function closeCandidates(
  open: OpenStrategy[],
  executions: Execution[],
  entryMs: number,
  perLot: number,
  expiryDay: boolean | null = null,
): CloseCandidate[] {
  const byId = new Map(executions.map((e) => [e._id, e]));
  const min = capturedMin(expiryDay);
  const out: CloseCandidate[] = [];
  for (const s of open) {
    const e = byId.get(s.id);
    if (!e || s.exitMs <= entryMs) continue; // gone by then anyway
    const sells = e.legs.filter((l) => legSign(l) === -1 && isLegOpen(l));
    if (!sells.length) continue;
    const collected = sells.reduce((sum, l) => sum + (filled(l.entry_trade) ? l.entry_trade.price * l.entry_trade.quantity : 0), 0);
    const priced = sells.every((l) => typeof l.last_saw_price === "number");
    const remaining = priced ? sells.reduce((sum, l) => sum + l.last_saw_price! * l.entry_trade!.quantity, 0) : collected;
    const captured = priced && collected > 0 ? 1 - remaining / collected : null;
    const reason = s.exitMs - entryMs <= NEAR_EXIT_MS ? "near-exit" : captured !== null && captured >= min ? "captured" : null;
    if (!reason) continue;
    const candidate: CloseCandidate = {
      executionId: s.id,
      name: s.name,
      lots: s.lots,
      exit: hhmm(s.exitMs),
      reason,
      collected,
      remaining,
      captured,
      capturedMin: min,
      why: "",
      frees: s.lots * perLot,
    };
    candidate.why = closeCandidateWhy(candidate, expiryDay);
    out.push(candidate);
  }
  // Soonest exits first (least left to earn), then the least premium left per lot of margin.
  return out.sort((a, b) =>
    a.reason !== b.reason ? (a.reason === "near-exit" ? -1 : 1) : a.reason === "near-exit" ? a.exit.localeCompare(b.exit) : a.remaining / a.lots - b.remaining / b.lots,
  );
}

/**
 * The fewest candidates, best first, that cover the shortfall (`needed` beyond the `usable` share of free
 * margin); none if even all of them together can't make room for one lot.
 */
export function planEarlyClose(
  entryMs: number,
  needed: number,
  usable: number,
  oneLot: number,
  candidates: CloseCandidate[],
  expiryDay: boolean | null = null,
): EarlyClosePlan {
  const entry = hhmm(entryMs);
  const shortfall = needed - usable;
  const total = candidates.reduce((s, c) => s + c.frees, 0);
  const min = capturedMin(expiryDay);
  const bar = Math.round(min * 100);
  const base = { entry, shortfall, candidates, picked: [] as string[], frees: 0, expiryDay, capturedMin: min };
  if (!candidates.length) {
    return {
      ...base,
      note: `No open strategy exits within 15 minutes of it or has captured ${bar}% of its premium (${captureBarLabel(expiryDay)}).`,
    };
  }
  if (usable + total < oneLot) {
    return { ...base, note: `Closing all ${candidates.length} candidate(s) frees about ₹${Math.round(total).toLocaleString("en-IN")}, still not enough for 1 lot.` };
  }
  let frees = 0;
  const picked: string[] = [];
  for (const c of candidates) {
    if (frees >= shortfall) break;
    picked.push(c.executionId);
    frees += c.frees;
  }
  const covers = frees >= shortfall;
  return {
    ...base,
    picked,
    frees,
    note: covers ? "Closing these covers the whole entry." : `Closing these leaves about ₹${Math.round(shortfall - frees).toLocaleString("en-IN")} short; the entry would go in smaller.`,
  };
}
