// Black-76 on the forward. Index options settle on spot; the forward is spot scaled
// by the basis AlgoTest reports (implied_fut / spot), so r only matters for discounting.

export type OptionKind = "CE" | "PE";

const SQRT2PI = Math.sqrt(2 * Math.PI);

export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / SQRT2PI;
}

// Abramowitz-Stegun 7.1.26 based erf, max error ~1.5e-7.
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x / Math.SQRT2));
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

export function intrinsic(kind: OptionKind, F: number, K: number): number {
  return kind === "CE" ? Math.max(F - K, 0) : Math.max(K - F, 0);
}

export function price(kind: OptionKind, F: number, K: number, T: number, sigma: number, r = 0): number {
  if (T <= 0 || sigma <= 0) return intrinsic(kind, F, K);
  const vt = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * vt * vt) / vt;
  const d2 = d1 - vt;
  const df = Math.exp(-r * T);
  return kind === "CE" ? df * (F * normCdf(d1) - K * normCdf(d2)) : df * (K * normCdf(-d2) - F * normCdf(-d1));
}

/** Bisection IV solve; returns null when the price is outside no-arbitrage bounds. */
export function impliedVol(kind: OptionKind, target: number, F: number, K: number, T: number): number | null {
  if (!(target > 0) || T <= 0) return null;
  const floor = intrinsic(kind, F, K);
  if (target < floor - 1e-6) return null;
  let lo = 1e-4;
  let hi = 5;
  if (price(kind, F, K, T, hi) < target) return null;
  for (let i = 0; i < 80; i++) {
    const mid = 0.5 * (lo + hi);
    if (price(kind, F, K, T, mid) > target) hi = mid;
    else lo = mid;
    if (hi - lo < 1e-6) break;
  }
  return 0.5 * (lo + hi);
}

export interface Greeks {
  delta: number; // per 1 point of the underlying
  gamma: number;
  theta: number; // per calendar day
  vega: number; // per 1 vol point (1%)
}

export function greeks(kind: OptionKind, F: number, K: number, T: number, sigma: number): Greeks {
  if (T <= 0 || sigma <= 0) {
    const itm = kind === "CE" ? F > K : F < K;
    return { delta: itm ? (kind === "CE" ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0 };
  }
  const sqrtT = Math.sqrt(T);
  const vt = sigma * sqrtT;
  const d1 = (Math.log(F / K) + 0.5 * vt * vt) / vt;
  const pdf = normPdf(d1);
  return {
    delta: kind === "CE" ? normCdf(d1) : normCdf(d1) - 1,
    gamma: pdf / (F * vt),
    theta: -(F * pdf * sigma) / (2 * sqrtT) / 365,
    vega: (F * pdf * sqrtT) / 100,
  };
}

export const YEAR_MS = 365 * 24 * 3600 * 1000;
