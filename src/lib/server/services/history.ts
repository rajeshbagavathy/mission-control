import "server-only";

import { addDays, istDate } from "@/lib/analytics/time";
import { getExitedExecutions, getLiveExecutions } from "@/lib/server/algotest/client";
import { executionDateRange, kvGet, kvSet, loadExecutions, upsertExecutions } from "@/lib/server/db";

interface Coverage {
  from: string;
  to: string;
  syncedAt: string;
}

const CHUNK_DAYS = 30;
const RECENT_RESYNC_MS = 30 * 60_000;

async function syncRange(from: string, to: string): Promise<number> {
  let count = 0;
  for (let start = from; start <= to; start = addDays(start, CHUNK_DAYS)) {
    const end = [addDays(start, CHUNK_DAYS - 1), to].sort()[0];
    count += upsertExecutions(await getExitedExecutions(`${start}T00:00`, `${end}T23:59`));
  }
  return count;
}

/** Makes sure executions for [from, to] are cached locally, fetching only what's missing or stale. */
export async function ensureHistory(from: string, to: string, force = false): Promise<Coverage> {
  const today = istDate();
  const cov = kvGet<Coverage>("history_coverage");
  const yesterday = addDays(today, -1);
  const histTo = [to, yesterday].sort()[0];

  if (from <= histTo) {
    if (force || !cov) {
      await syncRange(from, histTo);
    } else {
      if (from < cov.from) await syncRange(from, addDays(cov.from, -1));
      const stale = Date.now() - Date.parse(cov.syncedAt) > RECENT_RESYNC_MS;
      if (histTo > cov.to || stale) await syncRange([addDays(cov.to, -1), from].sort().at(-1)!, histTo);
    }
  }
  if (to >= today) upsertExecutions(await getLiveExecutions());

  const next: Coverage = {
    from: cov && cov.from < from ? cov.from : from,
    to: cov && cov.to > histTo ? cov.to : histTo,
    syncedAt: new Date().toISOString(),
  };
  kvSet("history_coverage", next);
  return next;
}

export async function executionsBetween(from: string, to: string, force = false) {
  const coverage = await ensureHistory(from, to, force);
  return { coverage, stored: executionDateRange(), executions: loadExecutions(from, to) };
}
