import "server-only";

import { UNDERLYING_TOKENS } from "@/lib/algotest/types";
import { addDays, istDate, istMinute, isMarketHours } from "@/lib/analytics/time";
import { historical } from "@/lib/server/algotest/prices";
import { FYERS_INDEX_SYMBOLS, fyersHistory, fyersOptionChain } from "@/lib/server/fyers/client";
import { riskReport } from "@/lib/server/services/risk";
import { atmStraddle, type Straddle } from "@/lib/server/services/straddle";

/**
 * Everything the payoff page draws against one price axis: today's index candles, open interest by
 * strike for the expiry we hold, and the levels worth watching (yesterday/today/opening range,
 * where our SLs trigger, the biggest call and put OI strikes).
 */

const TTL_MS = 15_000;
const CANDLE_MIN = 1;
const OI_STRIKES = 40; // each side of ATM
const SL_GROUP_PCT = 0.05;

export interface MapCandle {
  t: string; // "HH:mm" IST, candle start
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface OiRow {
  strike: number;
  ceOi: number;
  peOi: number;
  ceChg: number; // vs the previous session
  peChg: number;
}

export type LevelGroup = "day" | "sl" | "oi" | "be" | "em"; // oi walls, breakevens and the straddle's expected move are added by the page

export interface KeyLevel {
  price: number;
  label: string;
  group: LevelGroup;
  detail?: string;
}

export interface MarketMap {
  ticker: string;
  at: string | null;
  candles: MapCandle[];
  candleSource: "fyers" | "algotest" | null;
  oi: { expiry: string; rows: OiRow[]; pcr: number | null; maxCall: number | null; maxPut: number | null } | null;
  levels: KeyLevel[];
  straddle: Straddle | null;
  notes: string[];
}

interface Params {
  ticker: string;
  brokerIds?: string[] | null;
  at?: string | null; // "HH:mm" replay
  expiryMs?: number | null; // expiry of the positions; OI is shown for it
}

type DayCandles = Map<string, MapCandle[]>; // IST date -> candles

function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const g = globalThis as { __marketMapCache?: Map<string, { at: number; value: Promise<T> }> };
  const cache = (g.__marketMapCache ??= new Map());
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = load();
  cache.set(key, { at: Date.now(), value });
  value.catch(() => cache.get(key)?.value === value && cache.delete(key));
  return value;
}

async function fyersCandles(ticker: string): Promise<DayCandles | null> {
  const symbol = FYERS_INDEX_SYMBOLS[ticker];
  if (!symbol) return null;
  const now = Math.floor(Date.now() / 1000);
  const rows = await fyersHistory(symbol, String(CANDLE_MIN), now - 7 * 86_400, now);
  if (!rows?.length) return null;
  const out: DayCandles = new Map();
  for (const [sec, o, h, l, c] of rows) {
    const ist = istMinute(sec * 1000);
    const day = ist.slice(0, 10);
    if (!out.has(day)) out.set(day, []);
    out.get(day)!.push({ t: ist.slice(11, 16), o, h, l, c });
  }
  return out;
}

/** AlgoTest only has 1-minute closes; fold them into CANDLE_MIN-minute bars (highs/lows from closes). */
async function algotestCandles(ticker: string): Promise<DayCandles | null> {
  const token = UNDERLYING_TOKENS[ticker];
  if (!token) return null;
  const today = istDate();
  const c = (await historical([token], `${addDays(today, -7)}T09:15`, `${today}T15:30`, isMarketHours() ? 60_000 : 12 * 3600_000))[token];
  if (!c?.timestamp.length) return null;
  const out: DayCandles = new Map();
  c.timestamp.forEach((ts, i) => {
    const close = c.close[i];
    if (!(close > 0)) return;
    const day = ts.slice(0, 10);
    const mins = Number(ts.slice(11, 13)) * 60 + Number(ts.slice(14, 16)) - 1; // stamps label the minute's close
    const start = Math.floor(mins / CANDLE_MIN) * CANDLE_MIN;
    const t = `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`;
    if (!out.has(day)) out.set(day, []);
    const list = out.get(day)!;
    const last = list.at(-1);
    if (last?.t === t) {
      last.h = Math.max(last.h, close);
      last.l = Math.min(last.l, close);
      last.c = close;
    } else list.push({ t, o: last?.c ?? close, h: close, l: close, c: close });
  });
  return out;
}

async function candles(ticker: string, notes: string[]): Promise<{ days: DayCandles | null; source: MarketMap["candleSource"] }> {
  const fy = await cached(`fy-candles|${ticker}`, () => fyersCandles(ticker)).catch((err) => {
    notes.push(`Fyers candles unavailable (${err instanceof Error ? err.message.slice(0, 80) : err}); using AlgoTest closes.`);
    return null;
  });
  if (fy) return { days: fy, source: "fyers" };
  const at = await cached(`at-candles|${ticker}`, () => algotestCandles(ticker)).catch(() => null);
  return { days: at, source: at ? "algotest" : null };
}

const toFyersDate = (isoDay: string) => isoDay.split("-").reverse().join("-");

async function openInterest(ticker: string, expiryMs: number | null | undefined, notes: string[]): Promise<MarketMap["oi"]> {
  const nearest = await cached(`oi|${ticker}|nearest`, () => fyersOptionChain(ticker, OI_STRIKES));
  if (!nearest) {
    notes.push("Connect Fyers in Settings to see open interest.");
    return null;
  }
  let chain = nearest;
  const wanted = expiryMs ? toFyersDate(istDate(expiryMs)) : null;
  const match = wanted ? nearest.data.expiryData.find((e) => e.date === wanted) : null;
  if (wanted && !match) notes.push(`Fyers has no chain for the ${wanted} expiry; showing the nearest one.`);
  if (match && match.expiry !== nearest.data.expiryData[0]?.expiry) {
    chain = (await cached(`oi|${ticker}|${match.expiry}`, () => fyersOptionChain(ticker, OI_STRIKES, match.expiry))) ?? nearest;
  }
  const by = new Map<number, OiRow>();
  for (const r of chain.data.optionsChain) {
    if (r.option_type !== "CE" && r.option_type !== "PE") continue;
    const row = by.get(r.strike_price) ?? { strike: r.strike_price, ceOi: 0, peOi: 0, ceChg: 0, peChg: 0 };
    if (r.option_type === "CE") {
      row.ceOi = r.oi ?? 0;
      row.ceChg = r.oich ?? 0;
    } else {
      row.peOi = r.oi ?? 0;
      row.peChg = r.oich ?? 0;
    }
    by.set(r.strike_price, row);
  }
  const rows = [...by.values()].sort((a, b) => a.strike - b.strike);
  const top = (key: "ceOi" | "peOi") => (rows.length ? rows.reduce((a, b) => (b[key] > a[key] ? b : a)).strike : null);
  const callOi = chain.data.callOi ?? rows.reduce((s, r) => s + r.ceOi, 0);
  const putOi = chain.data.putOi ?? rows.reduce((s, r) => s + r.peOi, 0);
  return {
    expiry: match?.date ?? chain.data.expiryData[0]?.date ?? "",
    rows,
    pcr: callOi ? putOi / callOi : null,
    maxCall: top("ceOi"),
    maxPut: top("peOi"),
  };
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-IN");

function dayLevels(days: DayCandles, today: string, at: string | null): { candles: MapCandle[]; levels: KeyLevel[] } {
  const todays = (days.get(today) ?? []).filter((c) => !at || c.t <= at);
  const prevDay = [...days.keys()].filter((d) => d < today).sort().at(-1);
  const prev = prevDay ? days.get(prevDay)! : [];
  const levels: KeyLevel[] = [];
  if (prev.length) {
    levels.push({ price: prev.at(-1)!.c, label: "Prev close", group: "day" });
    levels.push({ price: Math.max(...prev.map((c) => c.h)), label: "Prev high", group: "day" });
    levels.push({ price: Math.min(...prev.map((c) => c.l)), label: "Prev low", group: "day" });
  }
  if (todays.length) {
    levels.push({ price: Math.max(...todays.map((c) => c.h)), label: "Day high", group: "day" });
    levels.push({ price: Math.min(...todays.map((c) => c.l)), label: "Day low", group: "day" });
    const or = todays.filter((c) => c.t < "09:30");
    if (or.length && todays.some((c) => c.t >= "09:30")) {
      levels.push({ price: Math.max(...or.map((c) => c.h)), label: "OR high", group: "day", detail: "Opening range 09:15-09:30" });
      levels.push({ price: Math.min(...or.map((c) => c.l)), label: "OR low", group: "day", detail: "Opening range 09:15-09:30" });
    }
  }
  return { candles: todays, levels };
}

async function slLevels(ticker: string, brokerIds: string[] | null | undefined): Promise<KeyLevel[]> {
  const report = await riskReport();
  const legs = (report.tickers.find((t) => t.ticker === ticker)?.legs ?? [])
    .filter((l) => l.triggerSpot !== null && (!brokerIds?.length || brokerIds.includes(l.brokerId)))
    .sort((a, b) => a.triggerSpot! - b.triggerSpot!);
  const groups: (typeof legs)[] = [];
  for (const l of legs) {
    const g = groups.at(-1);
    if (g && Math.abs(l.triggerSpot! - g[0].triggerSpot!) / g[0].triggerSpot! * 100 <= SL_GROUP_PCT) g.push(l);
    else groups.push([l]);
  }
  return groups.map((g) => {
    const price = g.reduce((s, l) => s + l.triggerSpot!, 0) / g.length;
    const loss = g.reduce((s, l) => s + (l.lossAtSl ?? 0), 0);
    const contracts = new Set(g.map((l) => `${l.strike}${l.kind}`));
    return {
      price,
      label: `SL ${contracts.size === 1 ? [...contracts][0] : "mixed"}${g.length > 1 ? ` ×${g.length}` : ""}`,
      group: "sl" as const,
      detail: `${g.map((l) => `${l.side === -1 ? "Sell" : "Buy"} ${l.strike} ${l.kind} (${l.alias})`).join(", ")} · ${loss < 0 ? "−" : "+"}₹${fmt(Math.abs(loss))} vs entry at the SL`,
    };
  });
}

export async function marketMap(params: Params): Promise<MarketMap> {
  const { ticker } = params;
  const notes: string[] = [];
  const today = istDate();
  const at = params.at ?? null;

  const [{ days, source }, oi, sl, straddle] = await Promise.all([
    candles(ticker, notes),
    openInterest(ticker, params.expiryMs, notes).catch((err) => {
      notes.push(`Open interest unavailable: ${err instanceof Error ? err.message.slice(0, 120) : err}`);
      return null;
    }),
    at
      ? Promise.resolve<KeyLevel[]>([])
      : slLevels(ticker, params.brokerIds).catch((err) => {
          notes.push(`SL levels unavailable: ${err instanceof Error ? err.message.slice(0, 120) : err}`);
          return [];
        }),
    cached(`straddle|${ticker}|${params.expiryMs ?? ""}|${at ?? ""}`, () => atmStraddle(ticker, params.expiryMs, at)).catch((err) => {
      notes.push(`ATM straddle unavailable: ${err instanceof Error ? err.message.slice(0, 120) : err}`);
      return null;
    }),
  ]);

  const day = days ? dayLevels(days, today, at) : { candles: [], levels: [] };
  if (!days) notes.push("No index candles available.");
  if (at) notes.push("Replay: open interest is the live chain and SL levels are hidden (they're live-only).");

  return { ticker, at, candles: day.candles, candleSource: source, oi, levels: [...day.levels, ...sl], straddle, notes };
}
