import "server-only";

import fs from "node:fs";

import { appId, FYERS_UA, fyersAccessToken } from "@/lib/server/fyers/auth";
import { dataPath } from "@/lib/server/paths";

const DATA = "https://api-t1.fyers.in/data";

export const FYERS_INDEX_SYMBOLS: Record<string, string> = {
  NIFTY: "NSE:NIFTY50-INDEX",
  BANKNIFTY: "NSE:NIFTYBANK-INDEX",
  FINNIFTY: "NSE:FINNIFTY-INDEX",
  MIDCPNIFTY: "NSE:MIDCPNIFTY-INDEX",
  SENSEX: "BSE:SENSEX-INDEX",
  BANKEX: "BSE:BANKEX-INDEX",
};

async function get<T>(path: string): Promise<T | null> {
  const token = await fyersAccessToken();
  if (!token) return null;
  const res = await fetch(`${DATA}${path}`, {
    headers: { Authorization: `${appId()}:${token}`, "User-Agent": FYERS_UA },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as T & { s?: string };
  if (!res.ok || data.s !== "ok") throw new Error(`Fyers ${path.split("?")[0]} failed: ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

export interface FyersQuote {
  lp: number;
  bid: number;
  ask: number;
  prev_close_price: number;
}

/** LTPs keyed by Fyers symbol; null when Fyers isn't connected. */
export async function fyersQuotes(symbols: string[]): Promise<Map<string, FyersQuote> | null> {
  if (!(await fyersAccessToken())) return null;
  const out = new Map<string, FyersQuote>();
  for (let i = 0; i < symbols.length; i += 50) {
    const batch = symbols.slice(i, i + 50);
    const data = await get<{ d: { n: string; s: string; v: FyersQuote }[] }>(
      `/quotes?symbols=${encodeURIComponent(batch.join(","))}`,
    );
    for (const q of data?.d ?? []) if (q.s === "ok") out.set(q.n, q.v);
  }
  return out;
}

export interface OptionChainRow {
  symbol: string;
  strike_price: number;
  option_type: "CE" | "PE" | "";
  ltp: number;
  oi?: number;
  oich?: number; // change vs the previous session
  prev_oi?: number;
  volume?: number;
  greeks?: { delta: number; gamma: number; theta: number; vega: number; iv: number };
}

/** `expiry` is Fyers' epoch-seconds expiry id from `expiryData`; omitted = nearest expiry. */
export async function fyersOptionChain(underlying: string, strikeCount = 20, expiry?: string) {
  const symbol = FYERS_INDEX_SYMBOLS[underlying];
  if (!symbol) return null;
  const q = new URLSearchParams({ symbol, strikecount: String(strikeCount), greeks: "1" });
  if (expiry) q.set("timestamp", expiry);
  return get<{
    data: {
      optionsChain: OptionChainRow[];
      expiryData: { date: string; expiry: string }[]; // date is DD-MM-YYYY
      indiavixData?: { ltp: number };
      callOi?: number;
      putOi?: number;
    };
  }>(`/options-chain-v3?${q}`);
}

/** [epochSec, open, high, low, close, volume] */
export type FyersCandle = [number, number, number, number, number, number];

export async function fyersHistory(symbol: string, resolution: string, fromSec: number, toSec: number): Promise<FyersCandle[] | null> {
  const q = new URLSearchParams({
    symbol,
    resolution,
    date_format: "0",
    range_from: String(fromSec),
    range_to: String(toSec),
    cont_flag: "1",
  });
  const data = await get<{ candles: FyersCandle[] }>(`/history?${q}`);
  return data ? data.candles : null;
}

// --- Symbol master: AlgoTest leg token ("NSE_54532") -> Fyers symbol ("NSE:NIFTY26N0325850CE").
// Column 12 of Fyers' public F&O symbol master is the exchange token AlgoTest uses.

const MASTER_URLS = {
  NSE: "https://public.fyers.in/sym_details/NSE_FO.csv",
  BSE: "https://public.fyers.in/sym_details/BSE_FO.csv",
} as const;

/** An index option from the symbol master; `token` is AlgoTest's "<EXCHANGE>_<exchange token>". */
export interface FoOption {
  token: string;
  underlying: string;
  expiryMs: number;
  strike: number;
  type: "CE" | "PE";
}

interface Master {
  day: string;
  map: Map<string, string>;
  options: FoOption[];
}

const globalMaster = globalThis as unknown as { __fyersMaster?: Master };

async function loadMasterFiles(): Promise<Master> {
  const day = new Date().toISOString().slice(0, 10);
  if (globalMaster.__fyersMaster?.day === day && globalMaster.__fyersMaster.options) return globalMaster.__fyersMaster;

  const map = new Map<string, string>();
  const options: FoOption[] = [];
  for (const [exchange, url] of Object.entries(MASTER_URLS)) {
    const file = dataPath(`fyers-${exchange}_FO-${day}.csv`);
    if (!fs.existsSync(file)) {
      const res = await fetch(url, { headers: { "User-Agent": FYERS_UA }, cache: "no-store" });
      if (!res.ok) throw new Error(`Fyers symbol master ${exchange} -> HTTP ${res.status}`);
      fs.writeFileSync(file, await res.text());
    }
    // 8 expiry (epoch s), 9 Fyers symbol, 12 exchange token, 13 underlying, 15 strike, 16 option type
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const cols = line.split(",");
      if (cols.length <= 16 || !cols[9]) continue;
      const token = `${exchange}_${cols[12]}`;
      map.set(token, cols[9]);
      const type = cols[16].trim();
      if (type === "CE" || type === "PE") {
        options.push({ token, underlying: cols[13], expiryMs: Number(cols[8]) * 1000, strike: Number(cols[15]), type });
      }
    }
  }
  globalMaster.__fyersMaster = { day, map, options };
  return globalMaster.__fyersMaster;
}

async function loadMaster(): Promise<Map<string, string>> {
  return (await loadMasterFiles()).map;
}

/** Every listed option on `underlying` (public symbol master, no Fyers login needed). */
export async function fyersOptions(underlying: string): Promise<FoOption[]> {
  return (await loadMasterFiles()).options.filter((o) => o.underlying === underlying);
}

export async function fyersSymbolsFor(tokens: string[]): Promise<Map<string, string>> {
  const master = await loadMaster();
  const out = new Map<string, string>();
  for (const t of tokens) {
    const s = master.get(t);
    if (s) out.set(t, s);
  }
  return out;
}
