import "server-only";

import { UNDERLYING_TOKENS } from "@/lib/algotest/types";
import { istDate, isMarketHours } from "@/lib/analytics/time";
import { historical, type Candles } from "@/lib/server/algotest/prices";
import { fyersOptions, type FoOption } from "@/lib/server/fyers/client";

/**
 * Today's ATM straddle minute by minute: the strike nearest the index each minute and the
 * combined close of its call and put. Contracts come from the public symbol master and prices
 * from AlgoTest's 1-minute closes, so it works without a Fyers login.
 */

export interface StraddlePoint {
  t: string; // "HH:mm" IST, minute start (same convention as the map candles)
  spot: number;
  atm: number;
  ce: number;
  pe: number;
  straddle: number;
}

export interface Straddle {
  expiry: string; // "YYYY-MM-DD"
  step: number;
  points: StraddlePoint[];
}

/** Picks the positions' expiry when it's listed, else the nearest one still trading today. */
function pickExpiry(options: FoOption[], expiryMs: number | null | undefined): number | null {
  const today = istDate();
  const expiries = [...new Set(options.map((o) => o.expiryMs))].sort((a, b) => a - b);
  const wanted = expiryMs ? expiries.find((e) => istDate(e) === istDate(expiryMs)) : undefined;
  return wanted ?? expiries.find((e) => istDate(e) >= today) ?? null;
}

/** Most common gap between listed strikes (50 for NIFTY, 100 for SENSEX). */
function strikeStep(strikes: number[]): number {
  const counts = new Map<number, number>();
  for (let i = 1; i < strikes.length; i++) {
    const d = strikes[i] - strikes[i - 1];
    if (d > 0) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 50;
}

/** "2026-11-12T09:16:00" (labels the minute's close) -> "09:15". */
function minuteStart(ts: string): string {
  const m = Number(ts.slice(11, 13)) * 60 + Number(ts.slice(14, 16)) - 1;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

function byStamp(c: Candles | undefined): Map<string, number> {
  const out = new Map<string, number>();
  c?.timestamp.forEach((ts, i) => c.close[i] > 0 && out.set(ts, c.close[i]));
  return out;
}

export async function atmStraddle(ticker: string, expiryMs: number | null | undefined, at: string | null): Promise<Straddle | null> {
  const spotToken = UNDERLYING_TOKENS[ticker];
  if (!spotToken) return null;
  const options = await fyersOptions(ticker);
  const expiry = pickExpiry(options, expiryMs);
  if (expiry === null) return null;
  const listed = options.filter((o) => o.expiryMs === expiry);
  const strikes = [...new Set(listed.map((o) => o.strike))].sort((a, b) => a - b);
  if (!strikes.length) return null;
  const step = strikeStep(strikes);

  const today = istDate();
  const range = [`${today}T09:15`, `${today}T15:30`] as const;
  const maxAge = isMarketHours() ? 60_000 : 12 * 3600_000;
  const spotCandles = (await historical([spotToken], ...range, maxAge))[spotToken];
  if (!spotCandles?.timestamp.length) return null;

  const nearest = (v: number) => strikes.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
  const minutes = spotCandles.timestamp
    .map((ts, i) => ({ ts, t: minuteStart(ts), spot: spotCandles.close[i] }))
    .filter((m) => m.spot > 0 && (!at || m.t <= at))
    .map((m) => ({ ...m, atm: nearest(m.spot) }));
  if (!minutes.length) return null;

  const tokenOf = new Map(listed.map((o) => [`${o.strike}${o.type}`, o.token]));
  const atms = [...new Set(minutes.map((m) => m.atm))];
  const tokens = atms.flatMap((k) => [tokenOf.get(`${k}CE`), tokenOf.get(`${k}PE`)]).filter((t): t is string => !!t);
  const candles = await historical(tokens, ...range, maxAge);
  const closes = new Map(tokens.map((t) => [t, byStamp(candles[t])]));

  // Illiquid strikes can skip a minute; carry each contract's last close forward.
  const last = new Map<string, number>();
  const points: StraddlePoint[] = [];
  for (const m of minutes) {
    for (const t of tokens) {
      const c = closes.get(t)?.get(m.ts);
      if (c !== undefined) last.set(t, c);
    }
    const ce = last.get(tokenOf.get(`${m.atm}CE`) ?? "");
    const pe = last.get(tokenOf.get(`${m.atm}PE`) ?? "");
    if (ce === undefined || pe === undefined) continue;
    points.push({ t: m.t, spot: m.spot, atm: m.atm, ce, pe, straddle: Math.round((ce + pe) * 100) / 100 });
  }
  return { expiry: istDate(expiry), step, points };
}
