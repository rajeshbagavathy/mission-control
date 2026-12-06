import "server-only";

import { UNDERLYING_TOKENS, type Execution } from "@/lib/algotest/types";
import { impliedVol, YEAR_MS } from "@/lib/analytics/black76";
import { computePayoff, type PayoffLeg, type PayoffResult } from "@/lib/analytics/payoff";
import { filled, isLegOpen, legRealizedPnl, legSign, strategyKey } from "@/lib/analytics/positions";
import { istDate, istToMs, isMarketHours } from "@/lib/analytics/time";
import { getBrokers, getLiveExecutions } from "@/lib/server/algotest/client";
import { closeAt, historical } from "@/lib/server/algotest/prices";
import { retryTransient } from "@/lib/server/retry";
import { getMarks } from "@/lib/server/services/quotes";
import { getSettings } from "@/lib/server/services/settings";

export interface PayoffLegRow extends PayoffLeg {
  brokerId: string;
  brokerAlias: string;
  strategy: string;
  symbol: string;
  mtm: number;
}

export interface PayoffResponse {
  ticker: string | null;
  tickers: { ticker: string; openLegs: number; executions: number }[];
  brokers: { id: string; alias: string }[];
  mode: "live" | "replay";
  at: string | null;
  /** HH:mm IST when today's book had the most open legs — good default for replay after SLs. */
  suggestedAt: string | null;
  sessionRange: { first: string; last: string } | null;
  spot: number | null;
  priceSource: string;
  legs: PayoffLegRow[];
  realized: number;
  perBroker: { brokerId: string; alias: string; mtm: number; openLegs: number }[];
  payoff: PayoffResult | null;
}

interface Params {
  ticker?: string | null;
  brokerIds?: string[] | null;
  at?: string | null; // "HH:mm" IST for replay on today's session
  rangePct?: number;
}

export async function buildPayoff(params: Params): Promise<PayoffResponse> {
  const [brokers, all] = await Promise.all([
    retryTransient("payoff/getBrokers", () => getBrokers()),
    retryTransient("payoff/getLiveExecutions", () => getLiveExecutions()),
  ]);
  const aliasOf = new Map(brokers.map((b) => [b._id, b.alias]));
  const today = istDate();
  const replay = !!params.at;
  const atMs = replay ? istToMs(`${today} ${params.at}:59`) : undefined;

  const scoped = all.filter((e) => !params.brokerIds?.length || params.brokerIds.includes(e.broker));
  const tickers = summarizeTickers(scoped, atMs);
  const ticker = params.ticker && tickers.some((t) => t.ticker === params.ticker) ? params.ticker : (tickers[0]?.ticker ?? null);
  const executions = scoped.filter((e) => e.ticker === ticker);

  const stamps = all
    .flatMap((e) => e.legs.flatMap((l) => [l.entry_trade, l.exit_trade]))
    .filter(filled)
    .map((t) => t.traded_timestamp)
    .sort();
  const sessionRange = stamps.length ? { first: stamps[0].slice(11, 16), last: stamps.at(-1)!.slice(11, 16) } : null;
  const suggestedAt = peakOpenAt(executions);

  const base: PayoffResponse = {
    ticker,
    tickers,
    brokers: brokers.map((b) => ({ id: b._id, alias: b.alias })),
    mode: replay ? "replay" : "live",
    at: params.at ?? null,
    suggestedAt,
    sessionRange,
    spot: null,
    priceSource: replay ? "algotest-historical" : getSettings().priceSource,
    legs: [],
    realized: 0,
    perBroker: [],
    payoff: null,
  };
  if (!ticker) return base;

  const open = executions.flatMap((e) => e.legs.filter((l) => isLegOpen(l, atMs)).map((leg) => ({ e, leg })));
  const closedBefore = executions.flatMap((e) =>
    e.legs.filter(
      (l) => filled(l.entry_trade) && filled(l.exit_trade) && (atMs === undefined || istToMs(l.exit_trade.traded_timestamp) <= atMs),
    ),
  );
  const realized = closedBefore.reduce((s, l) => s + legRealizedPnl(l), 0);

  const tokens = [...new Set(open.map((o) => o.leg.token))];
  let spot: number | null = null;
  let ltp: Map<string, number> = new Map();
  let basis = 1;
  let source = base.priceSource;

  if (replay) {
    const underlyingToken = UNDERLYING_TOKENS[ticker];
    try {
      const candles = await retryTransient("payoff/historical", () =>
        historical(
          [underlyingToken, ...tokens],
          `${today}T09:15`,
          `${today}T15:30`,
          isMarketHours() ? 60_000 : 12 * 3600_000,
        ),
      );
      const atIst = `${today}T${params.at}`;
      spot = closeAt(candles[underlyingToken], atIst);
      ltp = new Map(tokens.map((t) => [t, closeAt(candles[t], atIst)] as const).filter((x): x is [string, number] => x[1] !== null));
    } catch (err) {
      console.error("[payoff] historical prices failed:", err);
    }
  } else {
    try {
      const marks = await retryTransient("payoff/getMarks", () => getMarks(tokens, [ticker], getSettings().priceSource, all));
      spot = marks.spot.get(ticker) ?? null;
      ltp = marks.ltp;
      source = marks.source;
      const nearestFut = open
        .map((o) => ({ exp: o.leg.expiry_date, fut: marks.impliedFut.get(o.leg.token) }))
        .filter((x) => x.fut)
        .sort((a, b) => a.exp.localeCompare(b.exp))[0]?.fut;
      if (spot && nearestFut) basis = nearestFut / spot;
    } catch (err) {
      console.error("[payoff] marks failed:", err);
    }
  }

  // Flat booked-P&L curve still needs a spot for the x-axis when marks/history flap.
  if (spot == null) {
    const underlyingToken = UNDERLYING_TOKENS[ticker];
    try {
      const candles = await retryTransient("payoff/spot-fallback", () =>
        historical([underlyingToken], `${today}T09:15`, `${today}T15:30`, 60_000),
      );
      const atIst = replay && params.at ? `${today}T${params.at}` : `${today}T15:30`;
      spot = closeAt(candles[underlyingToken], atIst) ?? closeAt(candles[underlyingToken], `${today}T15:29`);
      if (spot != null) source = "algotest-historical";
    } catch (err) {
      console.error("[payoff] spot fallback failed:", err);
    }
  }

  const nowMs = atMs ?? Date.now();
  const legs: PayoffLegRow[] = open.map(({ e, leg }) => {
    const kind = leg.option === "CE" || leg.option === "PE" ? leg.option : "FUT";
    const expiryMs = istToMs(leg.expiry_date);
    const mark = ltp.get(leg.token) ?? null;
    const T = Math.max(expiryMs - nowMs, 0) / YEAR_MS;
    const iv = kind !== "FUT" && mark && spot ? impliedVol(kind, mark, spot * basis, leg.strike, T) : null;
    const entry = leg.entry_trade!.price;
    const qty = leg.entry_trade!.quantity;
    return {
      id: leg.id,
      kind,
      strike: leg.strike,
      side: legSign(leg),
      qty,
      entry,
      ltp: mark,
      expiryMs,
      iv,
      brokerId: e.broker,
      brokerAlias: aliasOf.get(e.broker) ?? e.broker_type,
      strategy: strategyKey(e.name),
      symbol: leg.symbol,
      mtm: legSign(leg) * ((mark ?? entry) - entry) * qty,
    };
  });

  const perBroker = [...new Set(executions.map((e) => e.broker))].map((brokerId) => {
    const mine = legs.filter((l) => l.brokerId === brokerId);
    const booked = executions
      .filter((e) => e.broker === brokerId)
      .flatMap((e) => e.legs)
      .filter((l) => closedBefore.includes(l))
      .reduce((s, l) => s + legRealizedPnl(l), 0);
    return {
      brokerId,
      alias: aliasOf.get(brokerId) ?? brokerId,
      mtm: booked + mine.reduce((s, l) => s + l.mtm, 0),
      openLegs: mine.length,
    };
  });

  // After SLs / square-offs there are no open legs, but booked P&L should still plot as a
  // flat curve so the day is visible in live and late-session replay.
  const hadBook = legs.length > 0 || closedBefore.length > 0;
  return {
    ...base,
    spot,
    priceSource: source,
    legs,
    realized,
    perBroker,
    payoff:
      spot && hadBook
        ? computePayoff({ legs, spot, basis, nowMs, realized, rangePct: params.rangePct ?? 3 })
        : null,
  };
}

function summarizeTickers(executions: Execution[], atMs?: number) {
  const by = new Map<string, { ticker: string; openLegs: number; executions: number }>();
  for (const e of executions) {
    const t = by.get(e.ticker) ?? { ticker: e.ticker, openLegs: 0, executions: 0 };
    t.executions += 1;
    t.openLegs += e.legs.filter((l) => isLegOpen(l, atMs)).length;
    by.set(e.ticker, t);
  }
  return [...by.values()].sort((a, b) => b.openLegs - a.openLegs || b.executions - a.executions);
}

/** Minute of day (HH:mm) when the most legs were simultaneously open — best replay scrub after a full exit. */
function peakOpenAt(executions: Execution[]): string | null {
  const events: { m: number; d: 1 | -1 }[] = [];
  for (const e of executions) {
    for (const l of e.legs) {
      if (!filled(l.entry_trade)) continue;
      const entry = l.entry_trade.traded_timestamp.slice(11, 16);
      events.push({ m: hhmmToMin(entry), d: 1 });
      if (filled(l.exit_trade)) {
        events.push({ m: hhmmToMin(l.exit_trade.traded_timestamp.slice(11, 16)), d: -1 });
      }
    }
  }
  if (!events.length) return null;
  // Same-minute: apply entries before exits so the peak isn't undercounted.
  events.sort((a, b) => a.m - b.m || b.d - a.d);
  let open = 0;
  let bestOpen = 0;
  let best = events[0].m;
  for (const ev of events) {
    open += ev.d;
    if (open > bestOpen) {
      bestOpen = open;
      best = ev.m;
    }
  }
  return minToHhmm(best);
}

function hhmmToMin(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

function minToHhmm(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}
