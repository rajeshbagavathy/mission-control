import "server-only";

import type { AlgoBroker } from "@/lib/algotest/types";
import { getBrokerMargin } from "@/lib/server/algotest/client";
import { brokerApiStatus, brokerFunds, kindFor, type BrokerKind, type LoginMode } from "@/lib/server/brokers";
import { apiKindFor } from "@/lib/server/services/broker-api";

// Free margin per account: the broker's own API first; while that isn't connected,
// AlgoTest's on-demand broker query (it asks the broker live through AlgoTest's
// session, but reports only free margin - no margin-used figure).

export type FundsSource = "broker-api" | "algotest";

export interface AccountFunds {
  available: number;
  used: number | null;
  fetchedAt: string;
  source: FundsSource;
}

export interface AccountFundsResult {
  kind: BrokerKind | null;
  funds: AccountFunds | null;
  brokerApiError: string | null;
}

const FALLBACK_MAX_AGE_MS = 15_000;
const fallbackCache = new Map<string, { at: number; value: Promise<AccountFunds> }>();

function algotestFunds(brokerId: string): Promise<AccountFunds> {
  const hit = fallbackCache.get(brokerId);
  if (hit && Date.now() - hit.at < FALLBACK_MAX_AGE_MS) return hit.value;
  const value = getBrokerMargin(brokerId).then((m) => ({
    available: m.available,
    used: null,
    // Broker-document timestamps are UTC without a zone suffix.
    fetchedAt: new Date(Date.parse(`${m.updated_ts}Z`)).toISOString(),
    source: "algotest" as const,
  }));
  value.catch(() => fallbackCache.delete(brokerId));
  fallbackCache.set(brokerId, { at: Date.now(), value });
  return value;
}

/** IP whitelist / login-IP mismatch: don't keep hammering the broker API. */
function ipBlocked(kind: BrokerKind): string | null {
  const err = brokerApiStatus().find((s) => s.kind === kind)?.lastError;
  return err && /IP address/i.test(err.message) ? err.message : null;
}

export async function accountFunds(b: AlgoBroker, opts: { login?: LoginMode } = {}): Promise<AccountFundsResult> {
  const kind = await apiKindFor(b);
  let brokerApiError: string | null = kind
    ? null
    : kindFor(b.broker)
      ? "The broker API credentials belong to another account at this broker"
      : "No broker API integration for this broker type";
  if (kind) {
    const blocked = ipBlocked(kind);
    if (blocked) {
      brokerApiError = blocked;
    } else {
      try {
        const f = await brokerFunds(kind, { login: opts.login });
        return { kind, funds: { available: f.available, used: f.used, fetchedAt: f.fetchedAt, source: "broker-api" }, brokerApiError };
      } catch (err) {
        brokerApiError = err instanceof Error ? err.message : String(err);
      }
    }
  }
  try {
    return { kind, funds: await algotestFunds(b._id), brokerApiError };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { kind, funds: null, brokerApiError: `${brokerApiError}; AlgoTest fallback failed: ${why}` };
  }
}
