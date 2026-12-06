import "server-only";

import { UNDERLYING_TOKENS, type Execution } from "@/lib/algotest/types";
import { filled } from "@/lib/analytics/positions";
import { istDate } from "@/lib/analytics/time";
import { symbolsLtp, underlyingsLtp } from "@/lib/server/algotest/prices";
import { FYERS_INDEX_SYMBOLS, fyersQuotes, fyersSymbolsFor } from "@/lib/server/fyers/client";

export interface Marks {
  source: "algotest" | "fyers";
  ltp: Map<string, number>; // leg token -> last price
  impliedFut: Map<string, number>; // leg token -> forward implied by that option's chain
  spot: Map<string, number>; // ticker -> index level
}

/**
 * LTPs for leg tokens + spot for tickers. Fyers when requested and connected, else AlgoTest's public feed,
 * overlaid with the fresher prices AlgoTest shows on its own positions (`executions`).
 */
export async function getMarks(tokens: string[], tickers: string[], prefer: "algotest" | "fyers", executions: Execution[] = []): Promise<Marks> {
  if (prefer === "fyers") {
    const viaFyers = await fyersMarks(tokens, tickers).catch(() => null);
    if (viaFyers) return viaFyers;
  }
  const marks = await feedMarks(tokens, tickers);
  overlayLastSeen(marks, executions);
  return marks;
}

/**
 * The public feed's option closes are 1-minute candles that land about a minute late, and its index level
 * can freeze for good mid-session; AlgoTest's own `last_saw_price` on open legs moves every few seconds.
 */
function overlayLastSeen(marks: Marks, executions: Execution[]) {
  const seen = new Map<string, { leg: Execution["legs"][number]; ticker: string; prices: number[] }>();
  for (const e of executions) {
    if (e.status !== "StrategyStatus.Live") continue;
    for (const l of e.legs) {
      if (!filled(l.entry_trade) || filled(l.exit_trade) || !(typeof l.last_saw_price === "number" && l.last_saw_price > 0)) continue;
      const s = seen.get(l.token) ?? { leg: l, ticker: e.ticker, prices: [] };
      s.prices.push(l.last_saw_price);
      seen.set(l.token, s);
    }
  }
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  for (const [token, s] of seen) marks.ltp.set(token, median(s.prices));

  // On expiry day a same-strike CE/PE pair gives the index directly: K + C - P (no carry left).
  const today = istDate();
  for (const ticker of new Set([...seen.values()].map((s) => s.ticker))) {
    const legs = [...seen.values()].filter((s) => s.ticker === ticker && s.leg.expiry_date.slice(0, 10) === today);
    let best: { spot: number; gap: number } | null = null;
    for (const ce of legs.filter((s) => s.leg.option === "CE")) {
      const pe = legs.find((s) => s.leg.option === "PE" && s.leg.strike === ce.leg.strike);
      if (!pe) continue;
      const c = median(ce.prices);
      const p = median(pe.prices);
      if (!best || Math.abs(c - p) < best.gap) best = { spot: ce.leg.strike + c - p, gap: Math.abs(c - p) };
    }
    if (best) marks.spot.set(ticker, best.spot);
  }
}

async function feedMarks(tokens: string[], tickers: string[]): Promise<Marks> {
  const marks: Marks = { source: "algotest", ltp: new Map(), impliedFut: new Map(), spot: new Map() };
  const [legQuotes, spots] = await Promise.all([
    tokens.length ? symbolsLtp(tokens) : Promise.resolve(new Map()),
    underlyingsLtp(tickers.map((t) => UNDERLYING_TOKENS[t]).filter(Boolean)),
  ]);
  for (const [token, q] of legQuotes) {
    marks.ltp.set(token, q.close);
    if (q.implied_fut) marks.impliedFut.set(token, q.implied_fut);
  }
  for (const t of tickers) {
    const s = spots.get(UNDERLYING_TOKENS[t]);
    if (s) marks.spot.set(t, s.ltp);
  }
  return marks;
}

async function fyersMarks(tokens: string[], tickers: string[]): Promise<Marks | null> {
  const symbolByToken = await fyersSymbolsFor(tokens);
  const indexSymbols = tickers.map((t) => FYERS_INDEX_SYMBOLS[t]).filter(Boolean);
  const quotes = await fyersQuotes([...symbolByToken.values(), ...indexSymbols]);
  if (!quotes) return null;

  const marks: Marks = { source: "fyers", ltp: new Map(), impliedFut: new Map(), spot: new Map() };
  for (const [token, sym] of symbolByToken) {
    const q = quotes.get(sym);
    if (q) marks.ltp.set(token, q.lp);
  }
  for (const t of tickers) {
    const q = quotes.get(FYERS_INDEX_SYMBOLS[t]);
    if (q) marks.spot.set(t, q.lp);
  }
  return marks;
}
