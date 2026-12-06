import "server-only";

import { isMarketHours, istMinute } from "@/lib/analytics/time";

/** Same window as margin-watch: weekdays 08:30–09:15 IST plus market hours. */
export function watchersExpected(ms = Date.now()): boolean {
  if (isMarketHours(ms)) return true;
  const day = new Date(ms + 330 * 60_000).getUTCDay();
  const hhmm = istMinute(ms).slice(11);
  return day >= 1 && day <= 5 && hhmm >= "08:30" && hhmm < "09:15";
}

export type WatcherId = "auto-activate" | "margin-hedge";

export interface WatcherPulse {
  id: WatcherId;
  label: string;
  /** Max silence before we call it dead (ms). */
  staleAfterMs: number;
  lastBeatAt: number | null;
  lastDetail: string | null;
}

export interface WatcherAlert {
  id: WatcherId;
  label: string;
  severity: "stopped" | "stale-lock";
  message: string;
  silentForMs: number | null;
  lastBeatAt: string | null;
  lastDetail: string | null;
}

export interface WatchersHealth {
  expected: boolean;
  alerts: WatcherAlert[];
  watchers: {
    id: WatcherId;
    label: string;
    ok: boolean;
    lastBeatAt: string | null;
    ageMs: number | null;
    lastDetail: string | null;
    staleAfterMs: number;
  }[];
}

const LABELS: Record<WatcherId, string> = {
  "auto-activate": "Auto-activation (slot drain)",
  "margin-hedge": "Margin retry + hedge planner",
};

/** Activate every 15s → 3 misses. Margin/hedge every 20s → 3 misses. */
const STALE_MS: Record<WatcherId, number> = {
  "auto-activate": 45_000,
  "margin-hedge": 60_000,
};

const g = globalThis as unknown as {
  __watcherBeats?: Partial<Record<WatcherId, { at: number; detail: string | null }>>;
};

function beats() {
  return (g.__watcherBeats ??= {});
}

/** Call at the start (or end) of every successful scheduler tick. */
export function beatWatcher(id: WatcherId, detail?: string): void {
  beats()[id] = { at: Date.now(), detail: detail ?? null };
}

export function watchersHealth(opts?: {
  autoActivateLockHeld?: boolean;
  autoActivateLockAgeMs?: number | null;
}): WatchersHealth {
  const expected = watchersExpected();
  const now = Date.now();
  const store = beats();
  const uptimeMs = process.uptime() * 1000;
  const watchers = (Object.keys(LABELS) as WatcherId[]).map((id) => {
    const beat = store[id];
    const ageMs = beat ? now - beat.at : null;
    const staleAfterMs = STALE_MS[id];
    // Grace: right after boot, intervals may not have fired yet.
    const withinGrace = ageMs === null && uptimeMs < staleAfterMs;
    const ok = !expected || withinGrace || (ageMs !== null && ageMs < staleAfterMs);
    return {
      id,
      label: LABELS[id],
      ok,
      lastBeatAt: beat ? new Date(beat.at).toISOString() : null,
      ageMs,
      lastDetail: beat?.detail ?? null,
      staleAfterMs,
    };
  });

  const alerts: WatcherAlert[] = [];
  for (const w of watchers) {
    if (w.ok) continue;
    alerts.push({
      id: w.id,
      label: w.label,
      severity: "stopped",
      message:
        w.lastBeatAt == null
          ? `${w.label} has never ticked since this server started — background scheduling is not running.`
          : `${w.label} went silent for ${Math.round((w.ageMs ?? 0) / 1000)}s (limit ${Math.round(w.staleAfterMs / 1000)}s). Slots/hedges/retries may not run until the server watcher is restored.`,
      silentForMs: w.ageMs,
      lastBeatAt: w.lastBeatAt,
      lastDetail: w.lastDetail,
    });
  }

  const lockAge = opts?.autoActivateLockAgeMs ?? null;
  if (opts?.autoActivateLockHeld && lockAge != null && lockAge > 90_000) {
    alerts.push({
      id: "auto-activate",
      label: LABELS["auto-activate"],
      severity: "stale-lock",
      message: `Auto-activation lock has been held for ${Math.round(lockAge / 1000)}s — later passes are skipping. This is the failure mode that left Indra/Saranya slots unfilled.`,
      silentForMs: lockAge,
      lastBeatAt: watchers.find((w) => w.id === "auto-activate")?.lastBeatAt ?? null,
      lastDetail: watchers.find((w) => w.id === "auto-activate")?.lastDetail ?? null,
    });
  }

  return { expected, alerts, watchers };
}
