import "server-only";

import type {
  AlgoBroker,
  ExecutableStrategy,
  Execution,
  ExecutionInfo,
  MarginCalcPosition,
  MarginCalcResult,
  Portfolio,
  PortfolioBacktest,
  StartExecutionBody,
  StrategyExecutionConfig,
  StrategyExecutionConfigBody,
} from "@/lib/algotest/types";
import { getSession, refreshSession, type AlgoSession } from "@/lib/server/algotest/session";

const API = "https://api.algotest.in";

export class AlgoApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`AlgoTest ${path} -> HTTP ${status}: ${body.slice(0, 200)}`);
  }
}

function headers(s: AlgoSession, json: boolean): HeadersInit {
  return {
    Accept: "application/json",
    Cookie: `access_token_cookie=${s.accessToken}; csrf_access_token=${s.csrfToken}`,
    "X-CSRF-TOKEN-ACCESS": s.csrfToken,
    "User-Agent": s.userAgent,
    Origin: "https://algotest.in",
    Referer: "https://algotest.in/",
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

function redacted(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

async function call<T>(path: string, init: { method?: string; body?: unknown; safePath?: string; redact?: string[] } = {}): Promise<T> {
  const send = async (s: AlgoSession) =>
    fetch(`${API}${path}`, {
      method: init.method ?? "GET",
      headers: headers(s, init.body !== undefined),
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });

  let res = await send(await getSession());
  if (res.status === 401 || res.status === 422) {
    res = await send(await refreshSession());
  }
  if (!res.ok) throw new AlgoApiError(res.status, init.safePath ?? path.split("?")[0], redacted(await res.text(), init.redact ?? []));
  return (await res.json()) as T;
}

/**
 * Broker Setup → My Brokers. These are the requests the confirm page makes after Login.
 * 5paisa XTS "Continue without TOTP" posts an empty body. Firstock is a GET whose query
 * carries the account password and the 6-digit authenticator code; neither is logged.
 */
export function confirmXtsLogin(brokerId: string): Promise<{ msg?: string }> {
  return call(`/broker_login/xts_confirm/${brokerId}`, { method: "POST", body: {} });
}

export function confirmFivepaisaLogin(brokerId: string, requestToken: string): Promise<{ msg?: string }> {
  return call(`/broker_login/fivepaisa_confirm/${brokerId}`, {
    method: "POST",
    body: { RequestToken: requestToken },
    redact: [requestToken],
  });
}

export async function confirmFirstockLogin(brokerId: string, password: string, code: string): Promise<{ msg?: string }> {
  const q = new URLSearchParams({ password, totp: code });
  const safePath = `/broker_login/firstock_confirm/${brokerId}`;
  try {
    return await call(`/broker_login/firstock_confirm/${brokerId}?${q}`, {
      safePath,
      redact: [password, code, encodeURIComponent(password), encodeURIComponent(code)],
    });
  } catch (err) {
    if (err instanceof AlgoApiError) throw err;
    throw new AlgoApiError(0, safePath, "the login request failed before AlgoTest replied");
  }
}

export async function getBrokers(opts: { includeHidden?: boolean } = {}): Promise<AlgoBroker[]> {
  const data = await call<{ brokers: AlgoBroker[] }>("/brokers");
  const brokers = data.brokers.filter((b) => !b.deleted);
  if (opts.includeHidden) return brokers;
  const { withoutHiddenAccounts } = await import("@/lib/server/services/settings");
  return withoutHiddenAccounts(brokers);
}

/**
 * Squares off the given live executions on one broker - the web app's per-strategy "Square off", which
 * goes through the same endpoint as "Square off all" with the selection in `executions`.
 */
export function squareOffExecutions(brokerId: string, executionIds: string[]): Promise<unknown> {
  if (!executionIds.length) throw new Error("no executions to square off");
  return call("/execution/v2/square-off-all", {
    method: "PUT",
    body: { execution_type: "live", signal_execution: false, broker_ids: [brokerId], executions: executionIds },
  });
}

/** Today's live (non-signal) executions, including ones already squared off. */
export function getLiveExecutions(): Promise<Execution[]> {
  return call<Execution[]>("/execution/v2/executions?environment=live&is_signal=false");
}

/** Exited live executions between two IST datetimes ("YYYY-MM-DDTHH:mm"). */
export function getExitedExecutions(start: string, end: string): Promise<Execution[]> {
  const q = new URLSearchParams({ start_date: start, end_date: end, environment: "live", is_signal: "false" });
  return call<Execution[]>(`/execution/v2/exited-executions?${q}`);
}

export function getExecutionInfo(id: string): Promise<ExecutionInfo> {
  return call(`/execution/v2/execution-info/${id}`);
}

export function getStrategyExecutionConfig(strategyId: string): Promise<StrategyExecutionConfig> {
  return call(`/strategy_execution_config/${strategyId}`);
}

export function saveStrategyExecutionConfig(strategyId: string, body: StrategyExecutionConfigBody): Promise<unknown> {
  return call(`/strategy_execution_config/${strategyId}`, { method: "POST", body });
}

export async function searchExecutableStrategies(search: string): Promise<ExecutableStrategy[]> {
  const q = new URLSearchParams({ page: "1", page_size: "50", search });
  return (await call<{ data: ExecutableStrategy[] }>(`/executable-strategies?${q}`)).data;
}

export function getPortfolio(id: string): Promise<Portfolio> {
  return call(`/portfolio/${id}`);
}

/** Starts a backtest of every strategy in the portfolio; returns one backtest id per strategy. */
export function startPortfolioBacktest(portfolioId: string, start: string, end: string): Promise<{ backtest_ids: string[]; msg: string }> {
  return call("/backtest_portfolio", {
    method: "POST",
    body: { source: "WEB", portfolio: portfolioId, weekly_old_regime: false, start_date: start, end_date: end },
  });
}

/** The portfolio's latest backtest run (or the one at `runTs`). */
export function getPortfolioBacktest(portfolioId: string, runTs?: string): Promise<PortfolioBacktest> {
  return call(`/backtest_portfolio/${portfolioId}${runTs ? `?run_ts=${encodeURIComponent(runTs)}` : ""}`);
}

export interface AlgoPlan {
  expiration: string; // IST, no zone suffix
  live_execution: { max_strategies: number } | null;
}

/** The algo execution plan: how many live executions can be active on AlgoTest at once. */
export function getPlan(): Promise<AlgoPlan> {
  return call("/plans");
}

export interface AlgoUserQuota {
  backtestCount: number;
  backtestQuota: number;
  backtestPaid: number;
  backtestUnlimited: string | null; // UTC without zone suffix
}

export async function getBacktestQuota(): Promise<AlgoUserQuota> {
  const u = await call<Partial<AlgoUserQuota>>("/user");
  return {
    backtestCount: u.backtestCount ?? 0,
    backtestQuota: u.backtestQuota ?? 0,
    backtestPaid: u.backtestPaid ?? 0,
    backtestUnlimited: u.backtestUnlimited ?? null,
  };
}

/** Activates strategies for real on the given brokers (deploy window 08:00-15:40 IST). */
export function startExecution(body: StartExecutionBody): Promise<unknown> {
  return call("/execution/v2/start", { method: "POST", body });
}

/** Live funds straight from the broker; fails with 400 when the broker session is logged out. */
export function getBrokerMargin(brokerId: string): Promise<{ _id: string; available: number; updated_ts: string }> {
  return call(`/broker/${brokerId}/margin`);
}

export function calculateMargin(positions: MarginCalcPosition[], expiryDay: boolean): Promise<MarginCalcResult> {
  return call<MarginCalcResult>("/marginCalcAPI/calculate_margin", {
    method: "POST",
    body: { IndexPrices: {}, ListOfPosition: positions, CalculateForExpiryDay: expiryDay },
  });
}
