import "server-only";

import type { AlgoBroker } from "@/lib/algotest/types";
import { getBrokers } from "@/lib/server/algotest/client";
import { kindsFor, type BrokerKind } from "@/lib/server/brokers";
import { getSettings } from "@/lib/server/services/settings";

/**
 * Each broker integration logs in with one set of credentials (.env.local), so it belongs to one
 * AlgoTest account. An account without its own integration must not read another account's funds
 * or positions; it falls back to AlgoTest's own broker query instead.
 */

type BrokerRef = Pick<AlgoBroker, "_id" | "broker">;

const BROKERS_TTL_MS = 60_000;

/**
 * The account the integration belongs to: set in Settings, else the only account at that broker
 * not already claimed in Settings by its other integration.
 */
export function apiOwnerAmong(kind: BrokerKind, all: BrokerRef[]): string | null {
  const explicit = getSettings().brokerApiAccounts;
  const owner = explicit[kind];
  if (owner && all.some((b) => b._id === owner)) return owner;
  const claimed = new Set(Object.entries(explicit).filter(([k]) => k !== kind).map(([, id]) => id));
  const free = all.filter((b) => kindsFor(b.broker).includes(kind) && !claimed.has(b._id));
  return free.length === 1 ? free[0]._id : null;
}

export function apiKindAmong(b: BrokerRef, all: BrokerRef[]): BrokerKind | null {
  return kindsFor(b.broker).find((kind) => apiOwnerAmong(kind, all) === b._id) ?? null;
}

async function brokersCached(): Promise<AlgoBroker[]> {
  const g = globalThis as { __brokerApiBrokers?: { at: number; value: Promise<AlgoBroker[]> } };
  const hit = g.__brokerApiBrokers;
  if (hit && Date.now() - hit.at < BROKERS_TTL_MS) return hit.value;
  const value = getBrokers();
  g.__brokerApiBrokers = { at: Date.now(), value };
  value.catch(() => g.__brokerApiBrokers?.value === value && (g.__brokerApiBrokers = undefined));
  return value;
}

export async function apiKindFor(b: BrokerRef): Promise<BrokerKind | null> {
  return apiKindAmong(b, await brokersCached());
}
