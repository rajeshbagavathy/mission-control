import "server-only";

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

// 5paisa Xstream OpenAPI. Saranya's account.

const BASE = "https://Openapi.5paisa.com/VendorsAPI/Service1.svc";
const MONTHS: Record<string, string> = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
};

async function call(path: string, body: Record<string, unknown>, token?: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `bearer ${token}` } : {}) },
    body: JSON.stringify({ head: { Key: env("FIVEPAISA_USER_KEY") }, body }),
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  const data = await readJsonResponse(res, "5paisa");
  const head = (data.head ?? {}) as Record<string, unknown>;
  const out = (data.body ?? {}) as Record<string, unknown>;
  const message = String(out.Message ?? head.statusDescription ?? "");
  if (res.status === 401 || /invalid (access )?token|token (is )?expired|session expired|unauthori/i.test(message)) {
    throw new BrokerAuthError(`5paisa: ${message || `HTTP ${res.status}`}`);
  }
  if (!res.ok) throw new BrokerApiError(`5paisa ${path}: HTTP ${res.status} ${message}`);
  return out;
}

/** The RequestToken AlgoTest's 5paisa Xstream confirm exchanges after its login redirect. */
export async function fivepaisaRequestToken(): Promise<string> {
  const step1 = await call("/TOTPLogin", {
    Email_ID: env("FIVEPAISA_CLIENT_CODE"),
    TOTP: totp(env("FIVEPAISA_TOTP_SECRET")),
    PIN: env("FIVEPAISA_PIN"),
  });
  const requestToken = step1.RequestToken as string | undefined;
  if (!requestToken) throw new BrokerApiError(`5paisa TOTP login failed: ${String(step1.Message ?? "no RequestToken")}`);
  return requestToken;
}

async function login(): Promise<BrokerSession> {
  const clientCode = env("FIVEPAISA_CLIENT_CODE");
  const requestToken = await fivepaisaRequestToken();

  const step2 = await call("/GetAccessToken", {
    RequestToken: requestToken,
    EncryKey: env("FIVEPAISA_ENCRYPTION_KEY"),
    UserId: env("FIVEPAISA_USER_ID"),
  });
  const accessToken = step2.AccessToken as string | undefined;
  if (!accessToken) throw new BrokerApiError(`5paisa access token failed: ${String(step2.Message ?? "no AccessToken")}`);
  return {
    token: accessToken,
    clientCode: (step2.ClientCode as string) || clientCode,
    loggedInAt: new Date().toISOString(),
    date: istDate(),
  };
}

async function funds(session: BrokerSession): Promise<BrokerFunds> {
  const body = await call("/V4/Margin", { ClientCode: session.clientCode }, session.token);
  const m = ((body.EquityMargin as Record<string, unknown>[] | undefined) ?? [])[0];
  const available = num(m?.NetAvailableMargin ?? m?.AvailableMargin);
  if (!m || available === null) throw new BrokerApiError(`5paisa margin response had no EquityMargin: ${String(body.Message ?? "")}`);
  return {
    available,
    used: num(m.MarginUtilized ?? m.Mgn4Position),
    cash: num(m.Ledgerbalance ?? m.ALB),
    collateral: num(m.TotalCollateralValue ?? m.GHV),
    fetchedAt: new Date().toISOString(),
    raw: m,
  };
}

/** "SENSEX 05 Nov 2026 CE 74000.00" -> "SENSEX|2026-11-05|CE|74000" */
function parseScripName(name: string): string | null {
  const m = /^(\S+)\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(CE|PE|XX)\s*([\d.]*)/.exec(name.trim());
  if (!m) return null;
  const month = MONTHS[m[3].toUpperCase()];
  if (!month) return null;
  const type = m[5] === "XX" ? "FUT" : m[5];
  return contractKey(m[1], `${m[4]}-${month}-${m[2].padStart(2, "0")}`, type, Number(m[6] || 0));
}

async function positions(session: BrokerSession): Promise<BrokerPosition[]> {
  const body = await call("/V2/NetPositionNetWise", { ClientCode: session.clientCode }, session.token);
  const rows = (body.NetPositionDetail as Record<string, unknown>[] | null) ?? [];
  return rows
    .filter((p) => p.ExchType === "D")
    .map((p) => ({
      token: `${p.Exch === "B" ? "BSE" : "NSE"}_${p.ScripCode}`,
      contract: parseScripName(String(p.ScripName ?? "")),
      symbol: String(p.ScripName ?? p.ScripCode),
      netQty: num(p.NetQty) ?? 0,
      buyQty: num(p.BuyQty) ?? 0,
      sellQty: num(p.SellQty) ?? 0,
      ltp: num(p.LTP),
      mtm: num(p.MTOM),
      realized: num(p.BookedPL),
      product: String(p.OrderFor ?? ""),
    }));
}

export const fivepaisa: BrokerAdapter = {
  kind: "fivepaisa",
  label: "5paisa Xstream",
  algoBrokerType: "Broker.FivePaisaXstream",
  requiredEnv: [
    "FIVEPAISA_USER_KEY",
    "FIVEPAISA_ENCRYPTION_KEY",
    "FIVEPAISA_USER_ID",
    "FIVEPAISA_CLIENT_CODE",
    "FIVEPAISA_PIN",
    "FIVEPAISA_TOTP_SECRET",
  ],
  login,
  funds,
  positions,
};
