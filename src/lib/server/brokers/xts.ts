import "server-only";

import { istDate } from "@/lib/analytics/time";
import {
  BrokerApiError,
  BrokerAuthError,
  env,
  num,
  readJsonResponse,
  type BrokerAdapter,
  type BrokerFunds,
  type BrokerPosition,
  type BrokerSession,
} from "@/lib/server/brokers/types";

// 5paisa's XTS (Symphony) Interactive API. Muthu's account.
// Only one session is allowed per appKey, so these keys must belong to an app AlgoTest doesn't use.

const base = () => `${(process.env.XTS_BASE_URL || "https://xtsmum.5paisa.com").replace(/\/+$/, "")}/interactive`;

const FO_SEGMENTS: Record<string, string> = { NSEFO: "NSE", BSEFO: "BSE", "2": "NSE", "12": "BSE" };

async function call(path: string, init: RequestInit & { token?: string } = {}): Promise<unknown> {
  const res = await fetch(`${base()}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.token ? { authorization: init.token } : {}) },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const data = await readJsonResponse(res, "XTS");
  if (data.type === "success") return data.result;
  const message = String(data.description ?? data.message ?? data.error ?? `HTTP ${res.status}`);
  // Static-IP whitelist / login-IP mismatch: drop the session (BrokerAuthError) so we stop
  // retrying XTS and fall back to AlgoTest for free margin until the allowed IP is used again.
  if (/IP address/i.test(message)) {
    throw new BrokerAuthError(
      `XTS ${path}: ${message} Free margin will use AlgoTest until you log in from the whitelisted IP.`,
    );
  }
  if (res.status === 401 || res.status === 403 || /token|session|logged ?out|unauthori/i.test(message)) {
    throw new BrokerAuthError(`XTS: ${message}`);
  }
  throw new BrokerApiError(`XTS ${path}: ${message}`);
}

async function login(): Promise<BrokerSession> {
  const result = (await call("/user/session", {
    method: "POST",
    body: JSON.stringify({ appKey: env("XTS_APP_KEY"), secretKey: env("XTS_SECRET_KEY"), source: "WEBAPI" }),
  })) as { token?: string; userID?: string };
  if (!result?.token) throw new BrokerApiError("XTS login succeeded but returned no token");
  return { token: result.token, clientCode: result.userID ?? null, loggedInAt: new Date().toISOString(), date: istDate() };
}

async function funds(session: BrokerSession): Promise<BrokerFunds> {
  const result = (await call("/user/balance", { token: session.token })) as { BalanceList?: unknown };
  const list = Array.isArray(result?.BalanceList) ? result.BalanceList : result?.BalanceList ? [result.BalanceList] : [];
  const limits = (list[0] as { limitObject?: { RMSSubLimits?: Record<string, unknown> } } | undefined)?.limitObject?.RMSSubLimits;
  const available = num(limits?.netMarginAvailable);
  if (!limits || available === null) throw new BrokerApiError("XTS balance response had no RMSSubLimits.netMarginAvailable");
  return {
    available,
    used: num(limits.marginUtilized),
    cash: num(limits.cashAvailable),
    collateral: num(limits.collateral),
    fetchedAt: new Date().toISOString(),
    raw: limits,
  };
}

async function positions(session: BrokerSession): Promise<BrokerPosition[]> {
  const result = (await call("/portfolio/positions?dayOrNet=NetWise", { token: session.token })) as
    | { positionList?: Record<string, unknown>[] }
    | Record<string, unknown>[];
  const rows = Array.isArray(result) ? result : (result?.positionList ?? []);
  return rows
    .filter((p) => FO_SEGMENTS[String(p.ExchangeSegment)])
    .map((p) => {
      // 5paisa returns ExchangeInstrumentId; some XTS builds use ExchangeInstrumentID.
      const instrumentId = p.ExchangeInstrumentId ?? p.ExchangeInstrumentID;
      const exchange = FO_SEGMENTS[String(p.ExchangeSegment)];
      return {
        token: instrumentId != null && instrumentId !== "" ? `${exchange}_${instrumentId}` : `${exchange}_unknown`,
        contract: null,
        symbol: String(p.TradingSymbol ?? instrumentId ?? ""),
        netQty: num(p.Quantity) ?? 0,
        buyQty: num(p.OpenBuyQuantity) ?? 0,
        sellQty: num(p.OpenSellQuantity) ?? 0,
        ltp: null,
        mtm: num(p.MTM),
        realized: num(p.RealizedMTM),
        product: String(p.ProductType ?? ""),
      };
    });
}

export const xts: BrokerAdapter = {
  kind: "xts",
  label: "5paisa XTS",
  algoBrokerType: "Broker.FivePaisa",
  requiredEnv: ["XTS_APP_KEY", "XTS_SECRET_KEY"],
  login,
  funds,
  positions,
};
