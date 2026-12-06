import { istDate, isMarketHours } from "@/lib/analytics/time";
import { loadSession } from "@/lib/server/algotest/session";
import { brokerApiStatus } from "@/lib/server/brokers";
import { fyersStatus } from "@/lib/server/fyers/auth";
import { handle } from "@/lib/server/http";
import { autoActivationHealth } from "@/lib/server/services/auto-activation";
import { loadIncidents } from "@/lib/server/services/margin-retry";
import { latestReconciliation } from "@/lib/server/services/reconcile";
import { watchersHealth } from "@/lib/server/services/watcher-health";

const g = globalThis as unknown as { __watcherRestartAt?: number };

export function GET() {
  return handle(async () => {
    const session = loadSession();
    const incidents = Object.values(loadIncidents(istDate())?.incidents ?? {});
    const apis = brokerApiStatus();
    const recon = latestReconciliation().filter((r) => Date.now() - Date.parse(r.checkedAt) < 10 * 60_000);
    const aa = autoActivationHealth();
    let watchers = watchersHealth({
      autoActivateLockHeld: aa.lockHeld,
      autoActivateLockAgeMs: aa.lockAgeMs,
    });
    // Self-heal: if a market-hours scheduler looks dead, restart the intervals (at most once/min).
    if (watchers.expected && watchers.alerts.some((a) => a.severity === "stopped")) {
      const now = Date.now();
      if (!g.__watcherRestartAt || now - g.__watcherRestartAt > 60_000) {
        g.__watcherRestartAt = now;
        const { startMarginWatcher } = await import("@/lib/server/services/margin-watch");
        startMarginWatcher();
        watchers = watchersHealth({
          autoActivateLockHeld: aa.lockHeld,
          autoActivateLockAgeMs: aa.lockAgeMs,
        });
      }
    }
    return {
      marketOpen: isMarketHours(),
      algotest: {
        hasCredentials: !!(process.env.ALGOTEST_PHONE && process.env.ALGOTEST_PASSWORD),
        connected: !!session && session.expiresAt > Date.now() / 1000,
        expiresAt: session?.expiresAt ?? null,
        refreshedAt: session?.refreshedAt ?? null,
      },
      fyers: fyersStatus(),
      brokerApis: {
        configured: apis.filter((a) => a.configured).length,
        connected: apis.filter((a) => a.connected).length,
        total: apis.length,
      },
      marginAlerts: {
        incidents: incidents.length,
        openNakedLegs: incidents.reduce((s, i) => s + i.openNakedLegs, 0),
      },
      positionMismatches: recon.reduce((s, r) => s + r.mismatches.filter((m) => m.confirmed).length, 0),
      carryovers: recon
        .filter((r) => r.carryovers?.length)
        .map((r) => ({ brokerId: r.brokerId, alias: r.alias, legs: r.carryovers })),
      watchers,
    };
  });
}
