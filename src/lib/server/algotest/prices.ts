import "server-only";

// prices.algotest.in is AlgoTest's public market-data service (no auth). Tokens are
// "<EXCHANGE>_<exchange token>", the same ids used on execution legs.

const PRICES = "https://prices.algotest.in";

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${PRICES}${path}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`prices.algotest.in ${path} -> HTTP ${res.status}`);
  return (await res.json()) as T;
}

export interface ExecutionTime {
  entry_datetime: string; // "2026-10-30T09:26:59" IST
  exit_datetime: string;
  reentry_restriction_time: string | null;
}

export interface ExecutionTimeInput {
  ticker: string;
  reentry_restriction: unknown;
  strategy_type: string;
  entry_indicator: unknown;
  exit_indicator: unknown;
  entry_time_delta: number;
}

/** Today's entry/exit datetimes for each strategy, as the Activate popup computes them. */
export async function executionTimes(input: Record<string, ExecutionTimeInput>): Promise<Record<string, ExecutionTime>> {
  const res = await fetch(`${PRICES}/execution-time`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://algotest.in" },
    body: JSON.stringify(input),
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`prices.algotest.in /execution-time -> HTTP ${res.status}`);
  return (await res.json()) as Record<string, ExecutionTime>;
}

/** Last trading day ("YYYY-MM-DD") that AlgoTest's backtest data covers. */
export async function latestBacktestDate(): Promise<string> {
  return (await get<{ backtest_latest_date: string }>("/latest-backtest-date")).backtest_latest_date;
}

export interface SymbolQuote {
  id: string;
  underlying: string;
  option_type: "CE" | "PE" | "CASH" | "FUT" | string;
  expiry: string | null;
  strike: number | null;
  timestamp: string;
  close: number;
  implied_fut: number | null;
}

export async function symbolsLtp(tokens: string[]): Promise<Map<string, SymbolQuote>> {
  const out = new Map<string, SymbolQuote>();
  for (let i = 0; i < tokens.length; i += 50) {
    const batch = tokens.slice(i, i + 50);
    const data = await get<{ symbols: SymbolQuote[] }>(`/symbols-ltp?tokens=${encodeURIComponent(batch.join(","))}`);
    for (const s of data.symbols) out.set(s.id, s);
  }
  return out;
}

export async function underlyingsLtp(tokens: string[]): Promise<Map<string, { ltp: number; prev_close: number; candle: string }>> {
  const data = await get<Record<string, { ltp: number; prev_close: number; candle: string }>>(
    `/underlyings-ltp?tokens=${encodeURIComponent(tokens.join(","))}`,
  );
  return new Map(Object.entries(data));
}

export interface Candles {
  timestamp: string[];
  close: number[];
}

const HISTORICAL_MAX_TOKENS = 5;
const candleCache = new Map<string, { at: number; candles: Candles }>();

/** 1-minute candles (timestamps label the candle close, IST "YYYY-MM-DDTHH:mm:ss"). */
export async function historical(
  tokens: string[],
  start: string,
  end: string,
  maxAgeMs = 60_000,
): Promise<Record<string, Candles>> {
  const out: Record<string, Candles> = {};
  const missing: string[] = [];
  for (const t of new Set(tokens)) {
    const hit = candleCache.get(`${t}|${start}|${end}`);
    if (hit && Date.now() - hit.at < maxAgeMs) out[t] = hit.candles;
    else missing.push(t);
  }
  const batches: string[][] = [];
  for (let i = 0; i < missing.length; i += HISTORICAL_MAX_TOKENS) batches.push(missing.slice(i, i + HISTORICAL_MAX_TOKENS));
  const results = await Promise.all(
    batches.map((batch) =>
      get<Record<string, Candles>>(`/historical?${new URLSearchParams({ tokens: batch.join(","), start_dt: start, end_dt: end })}`),
    ),
  );
  for (const r of results) {
    for (const [t, c] of Object.entries(r)) {
      candleCache.set(`${t}|${start}|${end}`, { at: Date.now(), candles: c });
      out[t] = c;
    }
  }
  return out;
}

/** Close of the last candle at or before `atIst` ("YYYY-MM-DDTHH:mm"). */
export function closeAt(c: Candles | undefined, atIst: string): number | null {
  if (!c) return null;
  let value: number | null = null;
  for (let i = 0; i < c.timestamp.length; i++) {
    if (c.timestamp[i].slice(0, 16) > atIst) break;
    value = c.close[i];
  }
  return value;
}
