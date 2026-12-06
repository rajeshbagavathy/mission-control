import "server-only";

export type BrokerKind = "xts" | "fivepaisa" | "firstock" | "firstock2";

export interface BrokerSession {
  token: string;
  clientCode: string | null;
  loggedInAt: string; // ISO
  date: string; // IST trading date the session belongs to; all three brokers expire sessions daily
}

export interface BrokerFunds {
  available: number; // what the broker's RMS will let new orders use right now
  used: number | null;
  cash: number | null;
  collateral: number | null;
  fetchedAt: string;
  raw: unknown;
}

export interface BrokerPosition {
  token: string | null; // "NSE_54532" - same shape as AlgoTest leg tokens
  contract: string | null; // "SENSEX|2026-11-05|CE|74000", for brokers whose ids differ from exchange tokens
  symbol: string;
  netQty: number;
  buyQty: number;
  sellQty: number;
  ltp: number | null;
  mtm: number | null;
  realized: number | null;
  product: string;
}

export interface BrokerAdapter {
  kind: BrokerKind;
  label: string;
  algoBrokerType: string; // AlgoTest's broker enum for the account this adapter serves
  requiredEnv: string[];
  login(): Promise<BrokerSession>;
  funds(session: BrokerSession): Promise<BrokerFunds>;
  positions(session: BrokerSession): Promise<BrokerPosition[]>;
}

/** The broker rejected the session token; it has to log in again. */
export class BrokerAuthError extends Error {}

export class BrokerApiError extends Error {}

export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new BrokerApiError(`${name} is not set in .env.local`);
  return v;
}

export function contractKey(ticker: string, expiry: string, option: string, strike: number): string {
  const type = option === "CE" || option === "PE" ? option : "FUT";
  return `${ticker.toUpperCase()}|${expiry.slice(0, 10)}|${type}|${type === "FUT" ? 0 : strike}`;
}

export async function readJsonResponse(res: Response, broker: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new BrokerApiError(`${broker} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
}
