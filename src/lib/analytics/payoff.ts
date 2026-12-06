import { greeks, intrinsic, price, YEAR_MS, type Greeks } from "@/lib/analytics/black76";

export interface PayoffLeg {
  id: string;
  kind: "CE" | "PE" | "FUT";
  strike: number;
  side: 1 | -1;
  qty: number;
  entry: number;
  ltp: number | null;
  expiryMs: number;
  iv: number | null; // annualized, e.g. 0.14
}

export interface PayoffInput {
  legs: PayoffLeg[];
  spot: number;
  basis: number; // forward / spot for the nearest expiry
  nowMs: number;
  realized: number; // already-booked P&L added as a constant
  rangePct: number;
  steps?: number;
}

export interface PayoffPoint {
  spot: number;
  expiry: number;
  now: number;
}

export interface PayoffResult {
  points: PayoffPoint[];
  breakevens: number[];
  maxProfit: number;
  maxLoss: number;
  pnlNow: number; // T+0 at current spot
  greeks: Greeks; // position-weighted, in rupees per unit move
  targetExpiryMs: number;
}

const FALLBACK_IV = 0.15;

function legValue(leg: PayoffLeg, S: number, forward: number, T: number, iv: number): number {
  if (leg.kind === "FUT") return forward;
  return T > 0 ? price(leg.kind, forward, leg.strike, T, iv) : intrinsic(leg.kind, S, leg.strike);
}

export function computePayoff(input: PayoffInput): PayoffResult {
  const { legs, spot, basis, nowMs, realized, rangePct } = input;
  const steps = input.steps ?? 241;
  const ivs = legs.map((l) => l.iv).filter((v): v is number => v !== null && v > 0);
  const defaultIv = ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : FALLBACK_IV;
  const targetExpiryMs = legs.length ? Math.min(...legs.map((l) => l.expiryMs)) : nowMs;

  const lo = spot * (1 - rangePct / 100);
  const hi = spot * (1 + rangePct / 100);
  const points: PayoffPoint[] = [];
  for (let i = 0; i < steps; i++) {
    const S = lo + ((hi - lo) * i) / (steps - 1);
    let atExpiry = realized;
    let atNow = realized;
    for (const leg of legs) {
      const iv = leg.iv ?? defaultIv;
      const remainingAtTarget = Math.max(leg.expiryMs - targetExpiryMs, 0) / YEAR_MS;
      const remainingNow = Math.max(leg.expiryMs - nowMs, 0) / YEAR_MS;
      atExpiry += leg.side * leg.qty * (legValue(leg, S, S, remainingAtTarget, iv) - leg.entry);
      atNow += leg.side * leg.qty * (legValue(leg, S, S * basis, remainingNow, iv) - leg.entry);
    }
    points.push({ spot: S, expiry: atExpiry, now: atNow });
  }

  const breakevens: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if ((a.expiry < 0 && b.expiry >= 0) || (a.expiry >= 0 && b.expiry < 0)) {
      breakevens.push(a.spot + ((b.spot - a.spot) * -a.expiry) / (b.expiry - a.expiry));
    }
  }

  const total: Greeks = { delta: 0, gamma: 0, theta: 0, vega: 0 };
  let pnlNow = realized;
  for (const leg of legs) {
    const T = Math.max(leg.expiryMs - nowMs, 0) / YEAR_MS;
    const iv = leg.iv ?? defaultIv;
    const w = leg.side * leg.qty;
    pnlNow += w * (legValue(leg, spot, spot * basis, T, iv) - leg.entry);
    if (leg.kind === "FUT") {
      total.delta += w;
      continue;
    }
    const g = greeks(leg.kind, spot * basis, leg.strike, T, iv);
    total.delta += w * g.delta;
    total.gamma += w * g.gamma;
    total.theta += w * g.theta;
    total.vega += w * g.vega;
  }

  const expiryValues = points.map((p) => p.expiry);
  return {
    points,
    breakevens,
    maxProfit: Math.max(...expiryValues),
    maxLoss: Math.min(...expiryValues),
    pnlNow,
    greeks: total,
    targetExpiryMs,
  };
}
