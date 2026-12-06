import "server-only";

import { kvGet, kvSet } from "@/lib/server/db";

export interface AppSettings {
  /** Capital earmarked per broker _id (rupees). Missing = use broker-reported funds. */
  allocations: Record<string, number>;
  priceSource: "algotest" | "fyers";
  /** Portfolio-activation lot ratio per broker _id. Missing = 1x for the XTS account, 0.5x for the rest. */
  lotRatios: Record<string, number>;
  /** Re-activate margin-rejected strategies with a size that fits (XTS, Xstream and Firstock accounts). */
  autoMarginRetry: boolean;
  /** Far-OTM hedge buys ahead of entries that won't fit: off, plan-only, or placed for real. */
  hedgeMode: "off" | "dry-run" | "live";
  /** Square off the suggested early closes ahead of an entry that won't fit (needs hedge mode Live); off = suggest only. */
  autoEarlyClose: boolean;
  /** Most hedge lots per broker _id per day. Missing = 50 for Muthu (XTS baseline), 40 for Indra/Saranya, scaled with the lot ratio traded today. */
  hedgeLimits: Record<string, number>;
  /** Broker _ids that are one account split across brokers: each strategy goes to one of them, and they share one hedge limit. */
  linkedAccounts: string[][];
  /** Broker integration kind ("firstock", ...) -> the broker _id its .env.local credentials log in to. */
  brokerApiAccounts: Record<string, string>;
  /**
   * AlgoTest broker _ids hidden from Mission Control (still exist on AlgoTest).
   * Used for unused/migrated accounts like an old Xstream link.
   */
  hiddenAccounts: string[];
}

const DEFAULTS: AppSettings = {
  allocations: {},
  priceSource: "algotest",
  lotRatios: {},
  autoMarginRetry: true,
  hedgeMode: "dry-run",
  autoEarlyClose: true,
  hedgeLimits: {},
  linkedAccounts: [],
  brokerApiAccounts: {},
  hiddenAccounts: [],
};

export function linkedGroupOf(brokerId: string): string[] | null {
  return getSettings().linkedAccounts.find((g) => g.includes(brokerId)) ?? null;
}

export function getSettings(): AppSettings {
  return { ...DEFAULTS, ...(kvGet<Partial<AppSettings>>("settings") ?? {}) };
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const next = { ...getSettings(), ...patch };
  kvSet("settings", next);
  return next;
}

export function isAccountHidden(brokerId: string): boolean {
  return getSettings().hiddenAccounts.includes(brokerId);
}

/** Drop Mission Control–hidden AlgoTest brokers from operational lists. */
export function withoutHiddenAccounts<T extends { _id: string }>(brokers: T[]): T[] {
  const hidden = new Set(getSettings().hiddenAccounts);
  return hidden.size ? brokers.filter((b) => !hidden.has(b._id)) : brokers;
}

/** Hide an account locally and scrub settings that pointed at it. */
export function hideAccount(brokerId: string): AppSettings {
  const s = getSettings();
  if (s.hiddenAccounts.includes(brokerId)) return s;
  const { [brokerId]: _a, ...allocations } = s.allocations;
  const { [brokerId]: _r, ...lotRatios } = s.lotRatios;
  const { [brokerId]: _h, ...hedgeLimits } = s.hedgeLimits;
  const linkedAccounts = s.linkedAccounts.map((g) => g.filter((id) => id !== brokerId)).filter((g) => g.length >= 2);
  const brokerApiAccounts = Object.fromEntries(Object.entries(s.brokerApiAccounts).filter(([, id]) => id !== brokerId));
  return updateSettings({
    hiddenAccounts: [...s.hiddenAccounts, brokerId],
    allocations,
    lotRatios,
    hedgeLimits,
    linkedAccounts,
    brokerApiAccounts,
  });
}

export function unhideAccount(brokerId: string): AppSettings {
  const s = getSettings();
  return updateSettings({ hiddenAccounts: s.hiddenAccounts.filter((id) => id !== brokerId) });
}
