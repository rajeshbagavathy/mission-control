import "server-only";

import crypto from "node:crypto";

import { istDate } from "@/lib/analytics/time";
import { totp } from "@/lib/server/brokers/totp";
import {
  BrokerApiError,
  BrokerAuthError,
  contractKey,
  env,
  num,
  readJsonResponse,
  type BrokerAdapter,
  type BrokerFunds,
  type BrokerPosition,
  type BrokerSession,
} from "@/lib/server/brokers/types";

// Firstock V1 API. Each account has its own API app: FIRSTOCK_* (Indra) and FIRSTOCK2_* (a second account).

const BASE = "https://api.firstock.in/V1";
const FO_EXCHANGES: Record<string, string> = { NFO: "NSE", BFO: "BSE" };

async function call(path: string, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const data = await readJsonResponse(res, "Firstock");
  if (data.status === "success") return data.data;
  const err = (data.error ?? {}) as { message?: string };
  const message = `${String(data.name ?? data.code ?? res.status)}: ${err.message ?? String(data.message ?? "")}`;
  if (/INVALID_JKEY|session|expired/i.test(message) || res.status === 401) throw new BrokerAuthError(`Firstock ${message}`);
  if (/no data|not found|no positions|no record/i.test(message)) return [];
  throw new BrokerApiError(`Firstock ${path} ${message}`);
}

async function login(prefix: string): Promise<BrokerSession> {
  const secret = process.env[`${prefix}_TOTP_SECRET`];
  const data = (await call("/login", {
    userId: env(`${prefix}_USER_ID`),
    password: crypto.createHash("sha256").update(env(`${prefix}_PASSWORD`)).digest("hex"),
    TOTP: secret ? totp(secret) : "",
    vendorCode: env(`${prefix}_VENDOR_CODE`),
    apiKey: env(`${prefix}_API_KEY`),
  })) as { susertoken?: string; jKey?: string; actid?: string };
  const token = data?.susertoken ?? data?.jKey;
  if (!token) throw new BrokerApiError("Firstock login succeeded but returned no session token");
  return { token, clientCode: data.actid ?? env(`${prefix}_USER_ID`), loggedInAt: new Date().toISOString(), date: istDate() };
}

const authFor = (prefix: string) => (s: BrokerSession) => ({ userId: env(`${prefix}_USER_ID`), jKey: s.token });

const MONTHS: Record<string, string> = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
};

/** "NIFTY03NOV26P21500" -> "NIFTY|2026-11-03|PE|21500", "NIFTY25NOV26F" -> "NIFTY|2026-11-25|FUT|0" */
function parseTradingSymbol(symbol: string): string | null {
  const m = /^([A-Z&-]+?)(\d{2})([A-Z]{3})(\d{2})([CPF])(\d*(?:\.\d+)?)$/.exec(symbol.trim().toUpperCase());
  const month = m && MONTHS[m[3]];
  if (!m || !month) return null;
  const type = m[5] === "C" ? "CE" : m[5] === "P" ? "PE" : "FUT";
  return contractKey(m[1], `20${m[4]}-${month}-${m[2]}`, type, Number(m[6] || 0));
}

async function funds(auth: ReturnType<typeof authFor>, session: BrokerSession): Promise<BrokerFunds> {
  const d = (await call("/limit", auth(session))) as Record<string, unknown>;
  const used = num(d?.marginused);
  const cash = num(d?.cash);
  const available = num(d?.availableMargin) ?? (cash !== null ? cash + (num(d.payin) ?? 0) + (num(d.collateral) ?? 0) - (used ?? 0) : null);
  if (available === null) throw new BrokerApiError("Firstock limit response had no availableMargin");
  return { available, used, cash, collateral: num(d.collateral), fetchedAt: new Date().toISOString(), raw: d };
}

async function positions(auth: ReturnType<typeof authFor>, session: BrokerSession): Promise<BrokerPosition[]> {
  const rows = ((await call("/positionBook", auth(session))) as Record<string, unknown>[] | null) ?? [];
  return rows
    .filter((p) => FO_EXCHANGES[String(p.exchange)])
    .map((p) => {
      const total = num(p.totalMTM);
      const realized = num(p.RealizedPNL);
      return {
        token: `${FO_EXCHANGES[String(p.exchange)]}_${p.token}`,
        contract: parseTradingSymbol(String(p.tradingSymbol ?? "")),
        symbol: String(p.tradingSymbol ?? p.token),
        netQty: num(p.netQuantity) ?? 0,
        buyQty: (num(p.dayBuyQuantity) ?? 0) + (num(p.cfBuyQty) ?? 0),
        sellQty: (num(p.daySellQuantity) ?? 0) + (num(p.cfSellQty) ?? 0),
        ltp: num(p.lastTradedPrice),
        // totalMTM includes booked P&L; mtm is open P&L only, like the other brokers.
        mtm: total !== null ? Math.round((total - (realized ?? 0)) * 100) / 100 : null,
        realized,
        product: String(p.product ?? ""),
      };
    });
}

function firstockAdapter(kind: "firstock" | "firstock2", label: string, prefix: string): BrokerAdapter {
  const auth = authFor(prefix);
  return {
    kind,
    label,
    algoBrokerType: "Broker.Firstock",
    requiredEnv: ["USER_ID", "PASSWORD", "VENDOR_CODE", "API_KEY"].map((k) => `${prefix}_${k}`),
    login: () => login(prefix),
    funds: (s) => funds(auth, s),
    positions: (s) => positions(auth, s),
  };
}

export const firstock = firstockAdapter("firstock", "Firstock", "FIRSTOCK");
export const firstock2 = firstockAdapter("firstock2", "Firstock (2nd account)", "FIRSTOCK2");
