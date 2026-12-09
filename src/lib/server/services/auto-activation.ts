import "server-only";

import { istDate, istMinute, istToMs } from "@/lib/analytics/time";
import type { Execution } from "@/lib/algotest/types";
import { ensureBrokersLoggedIn } from "@/lib/server/algotest/broker-login";
import { getLiveExecutions, getPlan } from "@/lib/server/algotest/client";
import { kvGet, kvSet } from "@/lib/server/db";
import { HEDGE_NAME } from "@/lib/server/services/hedge-planner";
import {
  activatePortfolio,
  activationRuns,
  deployWindowOpen,
  previewActivation,
  type ActivationPreview,
  type ActivationRun,
} from "@/lib/server/services/portfolio-activation";

// The algo execution plan caps how many live executions AlgoTest runs at once (one per
// strategy per account); an execution stops counting once it's squared off. With portfolios
// bigger than the cap, the rest is activated in entry-time order as slots free up, keeping
// some back for the hedge planner. Each account (or group) can drain a different portfolio;
// they share one slot pool, earliest entry first across all assignments.

const KEY = "auto_activation";
export const DEFAULT_HEDGE_RESERVE = 9;
// AlgoTest enters at HH:MM:59 of the minute before the portfolio's entry minute.
const ACTIVATE_BY_MS = 90_000;
const MAX_ATTEMPTS = 2;
const PLAN_TTL_MS = 2 * 60_000; // credits can be topped up mid-session
const MAX_EVENTS = 100;

/** One portfolio drained onto a set of accounts. Several can run at once. */
export interface AutoActivationAssignment {
  portfolioId: string;
  portfolioName: string;
  brokerIds: string[];
  ratios: Record<string, number>;
  enabledAt: string;
}

/** @deprecated Prefer `assignments`. Kept so older UI fields still type-check during the transition. */
export type AutoActivationConfig = AutoActivationAssignment & { hedgeReserve: number };

export interface AutoActivationEvent {
  at: string;
  level: "info" | "warn" | "error";
  message: string;
}

interface State {
  date: string;
  assignments: AutoActivationAssignment[];
  hedgeReserve: number;
  /** Keys are `${portfolioId}|${strategyId}`. */
  attempts: Record<string, number>;
  missed: string[];
  warned: string[];
  events: AutoActivationEvent[];
}

/** Legacy kv shape from before multi-portfolio support. */
interface LegacyState {
  date: string;
  config?: (Omit<AutoActivationAssignment, "enabledAt"> & { enabledAt?: string; hedgeReserve?: number }) | null;
  assignments?: AutoActivationAssignment[];
  hedgeReserve?: number;
  attempts?: Record<string, number>;
  missed?: string[];
  warned?: string[];
  events?: AutoActivationEvent[];
}

export interface SlotUsage {
  limit: number | null;
  planExpires: string | null;
  active: number;
  activeHedges: number;
  hedgesToday: number;
  hedgeReserve: number;
  hedgeReserveLeft: number;
  free: number; // slots left for portfolio strategies
}

export interface QueueItem {
  strategyId: string;
  name: string;
  underlying: string;
  entry: string; // "HH:MM"
  exit: string;
  slots: number;
  status: "queued" | "missed" | "gave-up";
  eta: string | null; // "HH:MM" when enough slots should be free; null = free now
  fits: boolean; // projected to get its slots before the entry
  portfolioId: string;
  portfolioName: string;
  accountIds: string[];
  accountAliases: string[];
}

/** Executions (strategy x account) of one portfolio assignment. */
export interface PortfolioProgress {
  id: string;
  name: string;
  url: string;
  source: "auto" | "draft" | "last-activation";
  total: number;
  activated: number;
  pending: number;
  missed: number; // not activated and no longer queued: entry passed, failed twice, or account logged out
  accounts: { id: string; alias: string; ratio: number; activated: number; pending: number; missed: number }[];
}

/** Live runner pulse — proves the watcher is calling into activation (not just that assignments exist). */
export interface AutoActivationHealth {
  watcherTickAt: string | null;
  lastPassAt: string | null;
  lastPass: string | null;
  lockHeld: boolean;
  lockAgeMs: number | null;
}

export interface AutoActivationStatus {
  /** All active portfolio→account assignments. Empty when auto-activate is off. */
  assignments: AutoActivationAssignment[];
  hedgeReserve: number;
  /** First assignment + hedgeReserve, or null when off — for older UI that read a single config. */
  config: AutoActivationConfig | null;
  windowOpen: boolean;
  usage: SlotUsage;
  /** Combined progress across assignments (or the draft / last activation). */
  portfolio: PortfolioProgress | null;
  portfolios: PortfolioProgress[];
  queue: QueueItem[];
  events: AutoActivationEvent[];
  health: AutoActivationHealth;
}

const qKey = (portfolioId: string, strategyId: string) => `${portfolioId}|${strategyId}`;

function migrateState(raw: LegacyState | null, today: string): State {
  if (!raw || raw.date !== today) {
    return { date: today, assignments: [], hedgeReserve: DEFAULT_HEDGE_RESERVE, attempts: {}, missed: [], warned: [], events: [] };
  }
  let assignments = raw.assignments ?? [];
  if (!assignments.length && raw.config) {
    const c = raw.config;
    assignments = [
      {
        portfolioId: c.portfolioId,
        portfolioName: c.portfolioName,
        brokerIds: c.brokerIds,
        ratios: c.ratios,
        enabledAt: c.enabledAt ?? new Date().toISOString(),
      },
    ];
  }
  // Drop attempts keyed without a portfolio (pre-migration) — they no longer match.
  const attempts: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw.attempts ?? {})) if (k.includes("|")) attempts[k] = v;
  const missed = (raw.missed ?? []).filter((k) => k.includes("|"));
  return {
    date: today,
    assignments,
    hedgeReserve: raw.hedgeReserve ?? raw.config?.hedgeReserve ?? DEFAULT_HEDGE_RESERVE,
    attempts,
    missed,
    warned: raw.warned ?? [],
    events: raw.events ?? [],
  };
}

function loadState(): State {
  return migrateState(kvGet<LegacyState>(KEY), istDate());
}

function saveState(s: State): void {
  kvSet(KEY, s);
}

function log(s: State, level: AutoActivationEvent["level"], message: string): void {
  s.events = [{ at: new Date().toISOString(), level, message }, ...s.events].slice(0, MAX_EVENTS);
  (level === "info" ? console.info : console.warn)(`[auto-activate] ${message}`);
}

const ACTIVATING_STALE_MS = 90_000;
const g = globalThis as unknown as {
  __autoActivationPlan?: { at: number; limit: number | null; expires: string | null };
  __autoActivating?: boolean;
  __autoActivatingSince?: number;
  __autoActivateWatcherTickAt?: number;
  __autoActivateLastPassAt?: number;
  __autoActivateLastPass?: string;
};

/** Called by the dedicated watcher interval before each pass. */
export function noteWatcherTick(): void {
  g.__autoActivateWatcherTickAt = Date.now();
}

export function autoActivationHealth(): AutoActivationHealth {
  const since = g.__autoActivatingSince;
  return {
    watcherTickAt: g.__autoActivateWatcherTickAt ? new Date(g.__autoActivateWatcherTickAt).toISOString() : null,
    lastPassAt: g.__autoActivateLastPassAt ? new Date(g.__autoActivateLastPassAt).toISOString() : null,
    lastPass: g.__autoActivateLastPass ?? null,
    lockHeld: !!g.__autoActivating,
    lockAgeMs: g.__autoActivating && since ? Date.now() - since : null,
  };
}

function recordPass(result: string): void {
  g.__autoActivateLastPassAt = Date.now();
  g.__autoActivateLastPass = result;
  // Always update health; only log interesting passes so empty-queue heartbeats don't flood.
  const quiet = /queue empty|deploy window closed|no assignments/.test(result);
  if (!quiet) console.info(`[auto-activate] pass: ${result}`);
}

async function planLimit(opts?: { fresh?: boolean }): Promise<{ limit: number | null; expires: string | null }> {
  const cached = g.__autoActivationPlan;
  const ttl = cached?.limit ? PLAN_TTL_MS : 60_000;
  if (!opts?.fresh && cached && Date.now() - cached.at < ttl) return cached;
  const plan = await getPlan();
  const expired = !!plan.expiration && istToMs(plan.expiration) < Date.now();
  g.__autoActivationPlan = { at: Date.now(), limit: expired ? 0 : (plan.live_execution?.max_strategies ?? null), expires: plan.expiration ?? null };
  return g.__autoActivationPlan;
}

/** Drop the cached AlgoTest plan so the next read picks up topped-up credits. */
export function clearPlanLimitCache(): void {
  g.__autoActivationPlan = undefined;
}

function slotUsage(executions: Execution[], plan: { limit: number | null; expires: string | null }, hedgeReserve: number): SlotUsage {
  const today = istDate();
  const active = executions.filter((e) => e.active_on_server);
  const hedgesToday = executions.filter((e) => HEDGE_NAME.test(e.name) && e.creation_ts.slice(0, 10) === today).length;
  const hedgeReserveLeft = Math.max(0, hedgeReserve - hedgesToday);
  return {
    limit: plan.limit,
    planExpires: plan.expires,
    active: active.length,
    activeHedges: active.filter((e) => HEDGE_NAME.test(e.name)).length,
    hedgesToday,
    hedgeReserve,
    hedgeReserveLeft,
    free: plan.limit === null ? 0 : Math.max(0, plan.limit - active.length - hedgeReserveLeft),
  };
}

/** Live slot budget for portfolio strategies after keeping `hedgeReserve` credits for hedge buys. */
export async function getSlotUsage(opts?: { fresh?: boolean }): Promise<SlotUsage> {
  const s = loadState();
  const [executions, plan] = await Promise.all([getLiveExecutions(), planLimit({ fresh: opts?.fresh })]);
  return slotUsage(executions, plan, s.hedgeReserve);
}

/** Current hedge-credit reserve setting (default 9). */
export function getHedgeReserve(): number {
  return loadState().hedgeReserve;
}

/** Raise/keep the hedge reserve (credits never offered to portfolio strategies). */
export function setHedgeReserve(n: number): number {
  const s = loadState();
  s.hedgeReserve = Math.max(0, Math.floor(n));
  saveState(s);
  log(s, "info", `Hedge credit reserve set to ${s.hedgeReserve} (portfolio activation will not use these slots).`);
  return s.hedgeReserve;
}

const entryDeadline = (entry: string) => istToMs(`${istDate()} ${entry}:00`) - ACTIVATE_BY_MS;

/**
 * Remaining strategies in entry order for one assignment. Slot ETA projection uses the shared
 * `free` / `exits` cursors so a merged multi-portfolio queue stays consistent.
 */
function buildQueueFor(
  preview: ActivationPreview,
  assignment: AutoActivationAssignment,
  brokerIds: string[],
  usage: SlotUsage,
  s: State,
  cursors: { free: number; exits: number[] },
): QueueItem[] {
  const now = Date.now();
  const aliases = new Map(preview.accounts.map((a) => [a.id, a.alias]));
  const queue: QueueItem[] = [];
  for (const row of preview.strategies) {
    const accountIds = row.cells.filter((c) => brokerIds.includes(c.brokerId) && c.status === "ready").map((c) => c.brokerId);
    const slots = accountIds.length;
    if (!slots) continue;
    const base = {
      strategyId: row.strategyId,
      name: row.name,
      underlying: row.underlying,
      entry: row.entry,
      exit: row.exit,
      slots,
      portfolioId: assignment.portfolioId,
      portfolioName: assignment.portfolioName,
      accountIds,
      accountAliases: accountIds.map((id) => aliases.get(id) ?? id),
    };
    const key = qKey(assignment.portfolioId, row.strategyId);
    const deadline = entryDeadline(row.entry);
    if (deadline <= now || s.missed.includes(key)) {
      queue.push({ ...base, status: "missed", eta: null, fits: false });
      continue;
    }
    if ((s.attempts[key] ?? 0) >= MAX_ATTEMPTS) {
      queue.push({ ...base, status: "gave-up", eta: null, fits: false });
      continue;
    }
    let at: number | null = null;
    while (cursors.free < slots && cursors.exits.length) {
      cursors.free++;
      at = cursors.exits.shift()!;
    }
    const fits = cursors.free >= slots && (at ?? now) < deadline;
    if (cursors.free >= slots) cursors.free -= slots;
    queue.push({ ...base, status: "queued", eta: at ? istMinute(at).slice(11) : null, fits });
  }
  return queue;
}

function exitTimes(executions: Execution[]): number[] {
  const now = Date.now();
  return executions
    .filter((e) => e.active_on_server && !HEDGE_NAME.test(e.name))
    .map((e) => istToMs(e.exit_time))
    .filter((t) => t > now)
    .sort((a, b) => a - b);
}

/** Merged queue across assignments, earliest entry first. */
function mergeQueues(items: QueueItem[]): QueueItem[] {
  return [...items].sort((a, b) => a.entry.localeCompare(b.entry) || a.portfolioName.localeCompare(b.portfolioName) || a.name.localeCompare(b.name));
}

/**
 * Upsert one assignment. An account can only belong to one portfolio queue: it's removed from
 * any other assignment. Empty assignments are dropped.
 */
export function upsertAssignment(
  input: Omit<AutoActivationAssignment, "enabledAt"> & { hedgeReserve?: number },
  opts: { resetCounters?: boolean } = {},
): void {
  const s = loadState();
  if (input.hedgeReserve !== undefined) s.hedgeReserve = input.hedgeReserve;
  const brokerIds = [...new Set(input.brokerIds)];
  const prev = s.assignments.find((a) => a.portfolioId === input.portfolioId);
  // Steal these accounts from any other portfolio, then replace this portfolio's assignment.
  s.assignments = s.assignments
    .filter((a) => a.portfolioId !== input.portfolioId)
    .map((a) => ({ ...a, brokerIds: a.brokerIds.filter((id) => !brokerIds.includes(id)) }))
    .filter((a) => a.brokerIds.length > 0);
  s.assignments.push({
    portfolioId: input.portfolioId,
    portfolioName: input.portfolioName,
    brokerIds,
    ratios: input.ratios,
    enabledAt: prev?.enabledAt ?? new Date().toISOString(),
  });

  if (opts.resetCounters) {
    const prefix = `${input.portfolioId}|`;
    for (const k of Object.keys(s.attempts)) if (k.startsWith(prefix)) delete s.attempts[k];
    s.missed = s.missed.filter((k) => !k.startsWith(prefix));
  }

  log(
    s,
    "info",
    `Assignment on for ${input.portfolioName} → ${brokerIds.length} account(s) (${s.assignments.length} portfolio queue(s), ${s.hedgeReserve} slots kept for hedges).`,
  );
  saveState(s);
  // Never leave a hung pass holding the global lock without a watchdog — runAutoActivation
  // itself clears stale locks, and the dedicated watcher interval will retry within 15s.
  void runAutoActivation().catch((err) => console.error("[auto-activate] follow-up pass failed:", err instanceof Error ? err.message : err));
}

/** Remove one portfolio's assignment, or clear everything when `portfolioId` is omitted. */
export function removeAssignment(portfolioId?: string): void {
  const s = loadState();
  if (!portfolioId) {
    if (!s.assignments.length) return;
    s.assignments = [];
    log(s, "info", "Turned off.");
    saveState(s);
    return;
  }
  const before = s.assignments.length;
  s.assignments = s.assignments.filter((a) => a.portfolioId !== portfolioId);
  if (s.assignments.length === before) return;
  log(s, "info", s.assignments.length ? `Removed queue for portfolio ${portfolioId}.` : "Turned off.");
  saveState(s);
}

/**
 * Replace-all helper used by the Summary strip "on" switch (one portfolio from last activation)
 * and by tests. Prefer `upsertAssignment` when adding a second portfolio.
 */
export function setAutoActivation(config: (Omit<AutoActivationAssignment, "enabledAt"> & { hedgeReserve?: number }) | null): void {
  if (!config) {
    removeAssignment();
    return;
  }
  const s = loadState();
  s.assignments = [];
  s.attempts = {};
  s.missed = [];
  s.warned = [];
  if (config.hedgeReserve !== undefined) s.hedgeReserve = config.hedgeReserve;
  saveState(s);
  upsertAssignment(config, { resetCounters: true });
}

/** One pass: activates whatever fits in the free slots, earliest entry first across all portfolios. */
export async function runAutoActivation(): Promise<void> {
  if (!deployWindowOpen()) {
    recordPass("skipped: deploy window closed");
    return;
  }
  if (g.__autoActivating) {
    const since = g.__autoActivatingSince ?? 0;
    const age = since ? Date.now() - since : 0;
    if (since && age < ACTIVATING_STALE_MS) {
      recordPass(`skipped: lock held ${Math.round(age / 1000)}s`);
      return;
    }
    console.warn(`[auto-activate] clearing stale in-progress lock (held ${Math.round(age / 1000)}s)`);
    g.__autoActivating = false;
    g.__autoActivatingSince = undefined;
  }
  const s = loadState();
  if (!s.assignments.length) {
    recordPass("skipped: no assignments");
    return;
  }
  g.__autoActivating = true;
  g.__autoActivatingSince = Date.now();
  try {
    const [executions, plan] = await Promise.all([getLiveExecutions(), planLimit()]);
    const usage = slotUsage(executions, plan, s.hedgeReserve);
    if (usage.limit === null) {
      if (!s.warned.includes("no-plan")) {
        s.warned.push("no-plan");
        log(s, "error", "AlgoTest returned no live execution plan - not activating anything.");
        saveState(s);
      }
      recordPass("skipped: no live execution plan");
      return;
    }

    const brokerIds = [...new Set(s.assignments.flatMap((a) => a.brokerIds))];
    const logins = await ensureBrokersLoggedIn(brokerIds);
    for (const r of logins) {
      if (r.deferred) continue;
      const key = `logged-out|${r.id}`;
      if (r.ok) {
        s.warned = s.warned.filter((k) => k !== key);
        if (r.signedIn) log(s, "info", `${r.alias} signed in on AlgoTest.`);
        continue;
      }
      if (s.warned.includes(key)) continue;
      s.warned.push(key);
      log(s, "warn", `${r.alias} could not be signed in on AlgoTest - ${r.error ?? "unknown error"}. Skipping it until the next attempt succeeds.`);
    }

    const previews = await Promise.all(
      s.assignments.map(async (a) => ({ assignment: a, preview: await previewActivation(a.portfolioId, a.ratios) })),
    );

    const cursors = { free: usage.free, exits: exitTimes(executions) };
    const perAssignment = previews.map(({ assignment, preview }) => {
      const loggedIn = preview.accounts.filter((a) => assignment.brokerIds.includes(a.id) && a.loggedIn).map((a) => a.id);
      return { assignment, preview, loggedIn, queue: buildQueueFor(preview, assignment, loggedIn, usage, s, cursors) };
    });

    const queue = mergeQueues(perAssignment.flatMap((x) => x.queue));
    for (const q of queue.filter((x) => x.status === "missed")) {
      const key = qKey(q.portfolioId, q.strategyId);
      if (s.missed.includes(key)) continue;
      s.missed.push(key);
      log(s, "warn", `${q.name} on ${q.portfolioName} (entry ${q.entry}) didn't get a free slot before its entry - skipped rather than entering late.`);
    }

    let free = usage.free;
    const batch: QueueItem[] = [];
    // Skip over items that need more slots than currently free so a large head item
    // can't block smaller later entries that would still fit before their deadline.
    for (const q of queue.filter((x) => x.status === "queued")) {
      if (q.slots > free) continue;
      batch.push(q);
      free -= q.slots;
    }
    const queued = queue.filter((x) => x.status === "queued").length;
    if (!batch.length) {
      saveState(s);
      recordPass(
        queued > 0
          ? `${usage.free} free, ${queued} queued, none fit now`
          : `${usage.free} free, queue empty (${s.assignments.length} assignment(s))`,
      );
      return;
    }
    recordPass(`activating ${batch.length}/${queued} with ${usage.free} free`);

    for (const q of batch) {
      const key = qKey(q.portfolioId, q.strategyId);
      s.attempts[key] = (s.attempts[key] ?? 0) + 1;
    }
    saveState(s);

    const byPortfolio = new Map<string, QueueItem[]>();
    for (const q of batch) {
      const list = byPortfolio.get(q.portfolioId) ?? [];
      list.push(q);
      byPortfolio.set(q.portfolioId, list);
    }

    let after = usage.active;
    for (const [portfolioId, items] of byPortfolio) {
      const assignment = s.assignments.find((a) => a.portfolioId === portfolioId);
      if (!assignment) continue;
      const loggedIn = perAssignment.find((x) => x.assignment.portfolioId === portfolioId)?.loggedIn ?? assignment.brokerIds;
      // Only the accounts this item still needs (intersection with assignment's logged-in set).
      const brokers = [...new Set(items.flatMap((q) => q.accountIds))].filter((id) => loggedIn.includes(id));
      if (!brokers.length) continue;
      try {
        const run = await activatePortfolio(
          portfolioId,
          brokers,
          items.map((q) => q.strategyId),
          assignment.ratios,
        );
        after += items.reduce((n, q) => n + q.slots, 0);
        for (const r of run.results) {
          const q = items.find((x) => x.strategyId === r.strategyId);
          if (r.ok) {
            log(
              s,
              "info",
              `Activated ${r.name} (entry ${q?.entry}) on ${Object.keys(r.brokers).length} account(s) for ${assignment.portfolioName} - ${after}/${usage.limit} slots in use.`,
            );
          } else {
            log(s, "error", `Activating ${r.name} for ${assignment.portfolioName} failed: ${r.error}`);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/already running/i.test(message)) log(s, "error", `Activating batch for ${assignment.portfolioName} failed: ${message}`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    recordPass(`failed: ${message}`);
    if (!/already running/i.test(message)) log(s, "error", `Auto-activation pass failed: ${message}`);
  } finally {
    const latest = loadState();
    saveState({ ...s, assignments: latest.assignments, hedgeReserve: latest.hedgeReserve });
    g.__autoActivating = false;
    g.__autoActivatingSince = undefined;
  }
}

/**
 * After Activate: auto-activation turns on for this portfolio on the selected accounts.
 * Same portfolio → merge accounts (so V1→Muthu then V1→Indra keeps both).
 * Different portfolio → new queue; those accounts leave any other portfolio's queue.
 */
export function followActivation(run: ActivationRun): void {
  if (!run.accounts.length) return;
  const s = loadState();
  const ratios = Object.fromEntries(run.accounts.map((a) => [a.id, a.ratio]));
  const existing = s.assignments.find((a) => a.portfolioId === run.portfolioId);
  const brokerIds = [...new Set([...(existing?.brokerIds ?? []), ...run.accounts.map((a) => a.id)])];
  const mergedRatios = { ...(existing?.ratios ?? {}), ...ratios };
  upsertAssignment(
    {
      portfolioId: run.portfolioId,
      portfolioName: run.portfolioName,
      brokerIds,
      ratios: mergedRatios,
      hedgeReserve: s.hedgeReserve,
    },
    { resetCounters: true },
  );
}

type Draft = Omit<AutoActivationAssignment, "enabledAt" | "portfolioName"> & { hedgeReserve?: number; portfolioName?: string };

/** Today's manual activations, one draft assignment per portfolio (accounts merged). */
function lastActivationsToday(): Draft[] {
  const today = istDate();
  const byPortfolio = new Map<string, Draft>();
  for (const run of activationRuns().filter((r) => istDate(Date.parse(r.at)) === today)) {
    const prev = byPortfolio.get(run.portfolioId);
    const ratios = Object.fromEntries(run.accounts.map((a) => [a.id, a.ratio]));
    const brokerIds = run.accounts.map((a) => a.id);
    if (!prev) {
      byPortfolio.set(run.portfolioId, {
        portfolioId: run.portfolioId,
        portfolioName: run.portfolioName,
        brokerIds,
        ratios,
        hedgeReserve: DEFAULT_HEDGE_RESERVE,
      });
    } else {
      prev.brokerIds = [...new Set([...prev.brokerIds, ...brokerIds])];
      prev.ratios = { ...prev.ratios, ...ratios };
      prev.portfolioName = run.portfolioName;
    }
  }
  return [...byPortfolio.values()];
}

function progressOf(
  preview: ActivationPreview,
  brokerIds: string[],
  queue: QueueItem[],
  source: PortfolioProgress["source"],
): PortfolioProgress {
  const pendingIds = new Set(
    queue.filter((q) => q.status === "queued" && q.portfolioId === preview.portfolioId).map((q) => q.strategyId),
  );
  const accounts = preview.accounts
    .filter((a) => brokerIds.includes(a.id))
    .map((a) => {
      const cells = preview.strategies.map((s) => ({ s, c: s.cells.find((c) => c.brokerId === a.id)! }));
      const activated = cells.filter(({ c }) => c.status === "already-active").length;
      const ready = cells.filter(({ c }) => c.status === "ready");
      const pending = a.loggedIn ? ready.filter(({ s }) => pendingIds.has(s.strategyId)).length : 0;
      return { id: a.id, alias: a.alias, ratio: a.ratio, activated, pending, missed: ready.length - pending };
    });
  const sum = (k: "activated" | "pending" | "missed") => accounts.reduce((n, a) => n + a[k], 0);
  return {
    id: preview.portfolioId,
    name: preview.name,
    url: preview.url,
    source,
    total: sum("activated") + sum("pending") + sum("missed"),
    activated: sum("activated"),
    pending: sum("pending"),
    missed: sum("missed"),
    accounts,
  };
}

function combineProgress(portfolios: PortfolioProgress[]): PortfolioProgress | null {
  if (!portfolios.length) return null;
  if (portfolios.length === 1) return portfolios[0];
  const accounts = portfolios.flatMap((p) => p.accounts);
  const sum = (k: "activated" | "pending" | "missed" | "total") => portfolios.reduce((n, p) => n + p[k], 0);
  return {
    id: portfolios.map((p) => p.id).join(","),
    name: portfolios.map((p) => p.name).join(" + "),
    url: portfolios[0].url,
    source: portfolios[0].source,
    total: sum("total"),
    activated: sum("activated"),
    pending: sum("pending"),
    missed: sum("missed"),
    accounts,
  };
}

/**
 * Status for the UI. Covers active assignments, else a draft preview, else portfolios
 * last activated by hand today.
 */
export async function autoActivationStatus(draft?: Draft): Promise<AutoActivationStatus> {
  const s = loadState();
  const source: PortfolioProgress["source"] = s.assignments.length ? "auto" : draft ? "draft" : "last-activation";
  let drafts: Draft[] = s.assignments.length ? s.assignments : draft ? [draft] : lastActivationsToday();
  // On the Activate page, also preview the loaded portfolio when it isn't an active assignment yet.
  if (s.assignments.length && draft && !drafts.some((d) => d.portfolioId === draft.portfolioId)) {
    drafts = [...drafts, draft];
  }

  if (!drafts.length) {
    const [executions, plan] = await Promise.all([getLiveExecutions(), planLimit({ fresh: true })]);
    return {
      assignments: [],
      hedgeReserve: s.hedgeReserve,
      config: null,
      windowOpen: deployWindowOpen(),
      usage: slotUsage(executions, plan, s.hedgeReserve),
      portfolio: null,
      portfolios: [],
      queue: [],
      events: s.events,
      health: autoActivationHealth(),
    };
  }

  const [executions, plan] = await Promise.all([getLiveExecutions(), planLimit({ fresh: true })]);
  const usage = slotUsage(executions, plan, draft?.hedgeReserve ?? s.hedgeReserve);
  const cursors = { free: usage.free, exits: exitTimes(executions) };

  const built = await Promise.all(
    drafts.map(async (d) => {
      const preview = await previewActivation(d.portfolioId, d.ratios);
      const assignment: AutoActivationAssignment = {
        portfolioId: d.portfolioId,
        portfolioName: d.portfolioName ?? preview.name,
        brokerIds: d.brokerIds,
        ratios: d.ratios,
        enabledAt: s.assignments.find((a) => a.portfolioId === d.portfolioId)?.enabledAt ?? new Date().toISOString(),
      };
      const loggedIn = preview.accounts.filter((a) => d.brokerIds.includes(a.id) && a.loggedIn).map((a) => a.id);
      const queue = buildQueueFor(preview, assignment, loggedIn, usage, s, cursors);
      return { assignment, preview, queue, progress: progressOf(preview, d.brokerIds, queue, source) };
    }),
  );

  const queue = mergeQueues(built.flatMap((x) => x.queue));
  const portfolios = built.map((x) => x.progress);
  const assignments = s.assignments;
  const first = assignments[0];

  return {
    assignments,
    hedgeReserve: s.hedgeReserve,
    config: first ? { ...first, hedgeReserve: s.hedgeReserve } : null,
    windowOpen: deployWindowOpen(),
    usage,
    portfolio: combineProgress(portfolios),
    portfolios,
    queue,
    events: s.events,
    health: autoActivationHealth(),
  };
}
