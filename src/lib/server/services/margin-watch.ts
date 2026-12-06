import "server-only";

import { isMarketHours, istMinute } from "@/lib/analytics/time";
import { beatWatcher } from "@/lib/server/services/watcher-health";

const MARGIN_INTERVAL_MS = 20_000;
const ACTIVATE_INTERVAL_MS = 15_000;
const EVERY_MINUTE = 3; // margin-loop ticks — reconciliation cadence

declare global {
  var __marginWatch: ReturnType<typeof setInterval> | undefined;
  var __autoActivateWatch: ReturnType<typeof setInterval> | undefined;
  var __marginWatchRunning: boolean | undefined;
  var __autoActivateWatchRunning: boolean | undefined;
}

/** Weekdays 08:30-09:15 IST: positions carried from earlier days should surface before the open. */
function isPreOpen(ms = Date.now()): boolean {
  const day = new Date(ms + 330 * 60_000).getUTCDay();
  const hhmm = istMinute(ms).slice(11);
  return day >= 1 && day <= 5 && hhmm >= "08:30" && hhmm < "09:15";
}

function inWatchWindow(): boolean {
  return isMarketHours() || isPreOpen();
}

/**
 * Two independent loops so a slow/hung hedge or margin scan can never block slot drain:
 * 1) auto-activation every 15s (dynamic import each tick — survives Turbopack HMR)
 * 2) margin retry + hedge every 20s, reconcile ~every minute
 *
 * Safe to call again after HMR: clears prior intervals first.
 */
export function startMarginWatcher(): void {
  if (globalThis.__marginWatch) {
    clearInterval(globalThis.__marginWatch);
    globalThis.__marginWatch = undefined;
  }
  if (globalThis.__autoActivateWatch) {
    clearInterval(globalThis.__autoActivateWatch);
    globalThis.__autoActivateWatch = undefined;
  }

  console.info(
    `[margin-watch] watcher started (activate every ${ACTIVATE_INTERVAL_MS / 1000}s, margin/hedge every ${MARGIN_INTERVAL_MS / 1000}s)`,
  );
  beatWatcher("auto-activate", "started");
  beatWatcher("margin-hedge", "started");
  // Clear stuck in-flight flags from a previous interval that was cleared mid-run.
  globalThis.__autoActivateWatchRunning = false;
  globalThis.__marginWatchRunning = false;

  let marginTick = 0;
  const reported = new Set<string>();

  globalThis.__autoActivateWatch = setInterval(() => {
    if (!inWatchWindow() || globalThis.__autoActivateWatchRunning) return;
    globalThis.__autoActivateWatchRunning = true;
    void (async () => {
      try {
        // Dynamic import each tick so `next dev` HMR cannot leave this interval on a stale module.
        const [{ runAutoActivation, noteWatcherTick }, { beatWatcher }] = await Promise.all([
          import("@/lib/server/services/auto-activation"),
          import("@/lib/server/services/watcher-health"),
        ]);
        noteWatcherTick();
        beatWatcher("auto-activate", "tick");
        await runAutoActivation();
        beatWatcher("auto-activate", "ok");
      } catch (err) {
        console.error("[auto-activate] failed:", err instanceof Error ? err.message : err);
        try {
          const { beatWatcher } = await import("@/lib/server/services/watcher-health");
          beatWatcher("auto-activate", `error: ${err instanceof Error ? err.message : String(err)}`);
        } catch {
          /* ignore */
        }
      } finally {
        globalThis.__autoActivateWatchRunning = false;
      }
    })();
  }, ACTIVATE_INTERVAL_MS);

  globalThis.__marginWatch = setInterval(() => {
    if (!inWatchWindow() || globalThis.__marginWatchRunning) return;
    globalThis.__marginWatchRunning = true;
    const everyMinute = marginTick++ % EVERY_MINUTE === 0;
    void (async () => {
      try {
        const [{ scanMarginIncidents }, { runHedgePlanner }, { runReconciliation }, { beatWatcher }] = await Promise.all([
          import("@/lib/server/services/margin-retry"),
          import("@/lib/server/services/hedge-planner"),
          import("@/lib/server/services/reconcile"),
          import("@/lib/server/services/watcher-health"),
        ]);
        beatWatcher("margin-hedge", "tick");

        if (isMarketHours()) {
          // Hedges first: forecast shortfalls place buy batches before margin-retry may shrink lots.
          await runHedgePlanner().catch((err) => console.error("[hedge] planner failed:", err instanceof Error ? err.message : err));
          const { newIncidents, autoRetried } = await scanMarginIncidents(undefined, false, { autoRetry: true });
          for (const i of newIncidents) {
            console.warn(`[margin-watch] ${i.rejectedAt} ${i.strategy} on ${i.brokerAlias}: ${i.decision} - ${i.reason}`);
          }
          for (const i of autoRetried) {
            const r = i.autoRetry!;
            console.warn(
              `[margin-watch] AUTO RETRY ${i.strategy} on ${i.brokerAlias}: ${i.multiplier} → ${r.lots} lots ` +
                (r.ok ? "activated" : `FAILED: ${r.error}`),
            );
          }
        }

        if (everyMinute) {
          for (const r of await runReconciliation()) {
            for (const c of r.carryovers) {
              const id = `carry|${r.brokerId}|${c.key}|${c.qty}`;
              if (reported.has(id)) continue;
              reported.add(id);
              console.warn(
                `[margin-watch] CARRIED-OVER POSITION ${r.alias} ${c.symbol} ${c.qty} (opened ${c.openedOn}, nothing in AlgoTest manages it)`,
              );
            }
            for (const m of r.mismatches.filter((x) => x.confirmed)) {
              const id = `${r.brokerId}|${m.key}|${m.algotestQty}|${m.brokerQty}`;
              if (reported.has(id)) continue;
              reported.add(id);
              console.warn(`[margin-watch] POSITION MISMATCH ${r.alias} ${m.symbol}: AlgoTest ${m.algotestQty}, broker ${m.brokerQty}`);
            }
          }
        }
        beatWatcher("margin-hedge", everyMinute ? "ok+reconcile" : "ok");
      } catch (err) {
        console.error("[margin-watch] scan failed:", err instanceof Error ? err.message : err);
        try {
          const { beatWatcher } = await import("@/lib/server/services/watcher-health");
          beatWatcher("margin-hedge", `error: ${err instanceof Error ? err.message : String(err)}`);
        } catch {
          /* ignore */
        }
      } finally {
        globalThis.__marginWatchRunning = false;
      }
    })();
  }, MARGIN_INTERVAL_MS);
}
