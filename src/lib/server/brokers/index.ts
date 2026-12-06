import "server-only";

import { istDate, istMinute } from "@/lib/analytics/time";
import { firstock, firstock2 } from "@/lib/server/brokers/firstock";
import { fivepaisa } from "@/lib/server/brokers/fivepaisa";
import {
  BrokerAuthError,
  type BrokerAdapter,
  type BrokerFunds,
  type BrokerKind,
  type BrokerPosition,
  type BrokerSession,
} from "@/lib/server/brokers/types";
import { xts } from "@/lib/server/brokers/xts";
import { dataPath, readJson, writeJson } from "@/lib/server/paths";

export type { BrokerFunds, BrokerKind, BrokerPosition } from "@/lib/server/brokers/types";

export const ADAPTERS: Record<BrokerKind, BrokerAdapter> = { xts, fivepaisa, firstock, firstock2 };

/** The broker's primary integration; use `kindsFor` where a second account's integration matters. */
export function kindFor(algoBrokerType: string): BrokerKind | null {
  return kindsFor(algoBrokerType)[0] ?? null;
}

export function kindsFor(algoBrokerType: string): BrokerKind[] {
  return Object.values(ADAPTERS)
    .filter((a) => a.algoBrokerType === algoBrokerType)
    .map((a) => a.kind);
}

interface StoredState {
  session?: BrokerSession;
  lastError?: { at: string; message: string };
  lastAttemptAt?: string;
}

const FILE = () => dataPath("broker-sessions.json");
const load = () => readJson<Partial<Record<BrokerKind, StoredState>>>(FILE()) ?? {};

function update(kind: BrokerKind, patch: (s: StoredState) => StoredState): void {
  const all = load();
  all[kind] = patch(all[kind] ?? {});
  writeJson(FILE(), all);
}

export function missingEnv(kind: BrokerKind): string[] {
  return ADAPTERS[kind].requiredEnv.filter((k) => !process.env[k]);
}

/**
 * Automatic logins only happen before 09:00 IST so a fresh session can never knock out
 * anything mid-session; during and after market hours logins are manual from Settings.
 */
export function autoLoginAllowed(ms = Date.now()): boolean {
  return istMinute(ms).slice(11) < "09:00";
}

const AUTO_RETRY_MS = 10 * 60_000;
const inflightLogin = new Map<BrokerKind, Promise<BrokerSession>>();

export async function loginBroker(kind: BrokerKind): Promise<BrokerSession> {
  const existing = inflightLogin.get(kind);
  if (existing) return existing;
  const run = (async () => {
    const missing = missingEnv(kind);
    if (missing.length) throw new Error(`${ADAPTERS[kind].label}: missing ${missing.join(", ")} in .env.local`);
    update(kind, (s) => ({ ...s, lastAttemptAt: new Date().toISOString() }));
    try {
      const session = await ADAPTERS[kind].login();
      update(kind, () => ({ session, lastAttemptAt: new Date().toISOString() }));
      cache.delete(kind);
      console.info(`[brokers] ${ADAPTERS[kind].label} logged in`);
      return session;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      update(kind, (s) => ({ ...s, session: undefined, lastError: { at: new Date().toISOString(), message } }));
      throw err;
    }
  })();
  inflightLogin.set(kind, run);
  try {
    return await run;
  } finally {
    inflightLogin.delete(kind);
  }
}

export type LoginMode = "auto" | "never";

async function sessionFor(kind: BrokerKind, mode: LoginMode): Promise<BrokerSession> {
  const state = load()[kind];
  if (state?.session && state.session.date === istDate()) return state.session;
  const missing = missingEnv(kind);
  if (missing.length) throw new BrokerAuthError(`${ADAPTERS[kind].label} API not configured - add ${missing.join(", ")} to .env.local`);
  const lastAttempt = state?.lastAttemptAt ? Date.parse(state.lastAttemptAt) : 0;
  if (mode === "auto" && autoLoginAllowed() && Date.now() - lastAttempt > AUTO_RETRY_MS) {
    return loginBroker(kind);
  }
  throw new BrokerAuthError(
    `${ADAPTERS[kind].label} is not logged in today - use "Log in now" in Settings (automatic login only runs before 09:00 IST).`,
  );
}

async function withSession<T>(kind: BrokerKind, mode: LoginMode, fn: (s: BrokerSession) => Promise<T>): Promise<T> {
  const session = await sessionFor(kind, mode);
  try {
    return await fn(session);
  } catch (err) {
    if (err instanceof BrokerAuthError) {
      update(kind, (s) => ({ ...s, session: undefined, lastError: { at: new Date().toISOString(), message: err.message } }));
    }
    throw err;
  }
}

// XTS allows one balance/positions call per second, so reads are shared for a few seconds.
const CACHE_MS = 15_000;
const cache = new Map<BrokerKind, Map<string, { at: number; value: Promise<unknown> }>>();

function cached<T>(kind: BrokerKind, key: "funds" | "positions", load: () => Promise<T>, maxAgeMs: number): Promise<T> {
  const entries = cache.get(kind) ?? new Map();
  cache.set(kind, entries);
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.value as Promise<T>;
  const value = load();
  value.catch(() => {
    if (entries.get(key)?.value === value) entries.delete(key);
  });
  entries.set(key, { at: Date.now(), value });
  return value;
}

export function brokerFunds(kind: BrokerKind, opts: { login?: LoginMode; maxAgeMs?: number } = {}): Promise<BrokerFunds> {
  return cached(kind, "funds", () => withSession(kind, opts.login ?? "auto", (s) => ADAPTERS[kind].funds(s)), opts.maxAgeMs ?? CACHE_MS);
}

export function brokerPositions(kind: BrokerKind, opts: { login?: LoginMode; maxAgeMs?: number } = {}): Promise<BrokerPosition[]> {
  return cached(kind, "positions", () => withSession(kind, opts.login ?? "auto", (s) => ADAPTERS[kind].positions(s)), opts.maxAgeMs ?? CACHE_MS);
}

export interface BrokerApiStatus {
  kind: BrokerKind;
  label: string;
  configured: boolean;
  missingEnv: string[];
  connected: boolean;
  loggedInAt: string | null;
  lastError: { at: string; message: string } | null;
}

export function brokerApiStatus(): BrokerApiStatus[] {
  const all = load();
  return (Object.keys(ADAPTERS) as BrokerKind[]).map((kind) => {
    const s = all[kind];
    const missing = missingEnv(kind);
    const connected = !!s?.session && s.session.date === istDate();
    return {
      kind,
      label: ADAPTERS[kind].label,
      configured: !missing.length,
      missingEnv: missing,
      connected,
      loggedInAt: connected ? s!.session!.loggedInAt : null,
      lastError: s?.lastError && (!connected || s.lastError.at > s.session!.loggedInAt) ? s.lastError : null,
    };
  });
}
