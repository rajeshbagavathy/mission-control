import "server-only";

import type { AlgoBroker } from "@/lib/algotest/types";
import { confirmFirstockLogin, confirmFivepaisaLogin, confirmXtsLogin, getBrokers } from "@/lib/server/algotest/client";
import { fivepaisaRequestToken } from "@/lib/server/brokers/fivepaisa";
import { totp } from "@/lib/server/brokers/totp";
import { apiKindAmong } from "@/lib/server/services/broker-api";

export interface AlgoLoginResult {
  id: string;
  alias: string;
  ok: boolean;
  /** True only when this call performed the login. Already-open sessions stay false. */
  signedIn: boolean;
  /** A recent failure is not tried again for two minutes, so a bad code is not sent every 15 seconds. */
  deferred?: boolean;
  error?: string;
}

const inflight = new Map<string, Promise<void>>();
const failedAt = new Map<string, number>();
const RETRY_MS = 2 * 60_000;

function loggedIn(b: AlgoBroker): boolean {
  return !!b.logged_until && Date.parse(`${b.logged_until}Z`) > Date.now();
}

function messageOf(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/password=[^&\s]+/gi, "password=[redacted]").replace(/totp=[^&\s]+/gi, "totp=[redacted]");
}

function totpRejected(err: unknown): boolean {
  return /totp|otp|authenticator/i.test(messageOf(err));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait out the last few seconds of a 30s window so the code is still valid when AlgoTest checks it. */
async function freshCode(secret: string): Promise<string> {
  const left = 30_000 - (Date.now() % 30_000);
  if (left < 5_000) await sleep(left + 250);
  return totp(secret);
}

async function loginFirstock(brokerId: string, prefix: "FIRSTOCK" | "FIRSTOCK2"): Promise<void> {
  const password = process.env[`${prefix}_PASSWORD`];
  const secret = process.env[`${prefix}_TOTP_SECRET`];
  if (!password || !secret) throw new Error(`${prefix} password or authenticator secret is not set`);
  const send = () => freshCode(secret).then((code) => confirmFirstockLogin(brokerId, password, code));
  try {
    await send();
  } catch (err) {
    if (!totpRejected(err)) throw err;
    const left = 30_000 - (Date.now() % 30_000);
    await sleep(left + 250);
    await send();
  }
}

async function loginOne(b: AlgoBroker, all: AlgoBroker[]): Promise<void> {
  if (b.broker === "Broker.FivePaisa") {
    await confirmXtsLogin(b._id);
    return;
  }
  if (b.broker === "Broker.FivePaisaXstream") {
    await confirmFivepaisaLogin(b._id, await fivepaisaRequestToken());
    return;
  }
  if (b.broker === "Broker.Firstock") {
    const prefix = firstockPrefix(apiKindAmong(b, all));
    if (!prefix) {
      throw new Error("this Firstock account is not mapped in Settings, so there is no password to use");
    }
    await loginFirstock(b._id, prefix);
    return;
  }
  throw new Error(`no AlgoTest login is set up for ${b.broker}`);
}

function loginShared(b: AlgoBroker, all: AlgoBroker[]): Promise<void> {
  const existing = inflight.get(b._id);
  if (existing) return existing;
  const run = loginOne(b, all).finally(() => inflight.delete(b._id));
  inflight.set(b._id, run);
  return run;
}

/** Brokers the Activate "Sign in" button covers without a list from the UI. Xstream needs a separate undertaking. */
export function isOneClickAlgoLogin(broker: string): boolean {
  return broker === "Broker.Firstock" || broker === "Broker.FivePaisa";
}

/**
 * Signs logged-out AlgoTest brokers in before strategies start. 5paisa XTS is the
 * "Continue without TOTP" button. Xstream uses the RequestToken the 5paisa API login
 * already returns. Firstock uses the stored password and the same authenticator code
 * as Settings.
 */
export async function ensureBrokersLoggedIn(brokerIds: string[], opts: { force?: boolean } = {}): Promise<AlgoLoginResult[]> {
  const wanted = new Set(brokerIds);
  if (!wanted.size) return [];
  const all = await getBrokers({ includeHidden: true });
  const results: AlgoLoginResult[] = [];
  for (const id of wanted) {
    const b = all.find((x) => x._id === id);
    if (!b) {
      results.push({ id, alias: id, ok: false, signedIn: false, error: "not in the AlgoTest broker list" });
      continue;
    }
    if (loggedIn(b)) {
      failedAt.delete(id);
      results.push({ id, alias: b.alias, ok: true, signedIn: false });
      continue;
    }
    const last = failedAt.get(id) ?? 0;
    if (!opts.force && Date.now() - last < RETRY_MS) {
      results.push({ id, alias: b.alias, ok: false, signedIn: false, deferred: true });
      continue;
    }
    try {
      await loginShared(b, all);
      failedAt.delete(id);
      console.info(`[algotest] ${b.alias} signed in (${b.broker})`);
      results.push({ id, alias: b.alias, ok: true, signedIn: true });
    } catch (err) {
      failedAt.set(id, Date.now());
      results.push({ id, alias: b.alias, ok: false, signedIn: false, error: messageOf(err) });
    }
  }
  return results;
}

/**
 * Manual Activate-tab login: Firstock + 5paisa XTS only. Pass ids to limit the set;
 * omit them to sign in every configured account of those types.
 */
export async function signInAlgoBrokers(brokerIds?: string[]): Promise<AlgoLoginResult[]> {
  const all = await getBrokers({ includeHidden: true });
  const targets = brokerIds?.length
    ? brokerIds
    : all.filter((b) => b.configured && !b.deleted && isOneClickAlgoLogin(b.broker)).map((b) => b._id);
  return ensureBrokersLoggedIn(targets, { force: true });
}

function firstockPrefix(kind: string | null): "FIRSTOCK" | "FIRSTOCK2" | null {
  if (kind === "firstock") return "FIRSTOCK";
  if (kind === "firstock2") return "FIRSTOCK2";
  return null;
}
