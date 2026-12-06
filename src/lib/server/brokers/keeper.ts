import "server-only";

import { istDate, istMinute } from "@/lib/analytics/time";
import { ADAPTERS, brokerApiStatus, loginBroker } from "@/lib/server/brokers";
import type { BrokerKind } from "@/lib/server/brokers/types";

const INTERVAL_MS = 60_000;
const RETRY_MS = 10 * 60_000;

declare global {
  var __brokerKeeper: ReturnType<typeof setInterval> | undefined;
}

function preMarketWindow(ms = Date.now()): boolean {
  const day = new Date(`${istDate(ms)}T00:00:00Z`).getUTCDay();
  const hhmm = istMinute(ms).slice(11);
  return day >= 1 && day <= 5 && hhmm >= "08:00" && hhmm < "09:00";
}

/** Logs every configured broker in between 08:00 and 09:00 IST on weekdays, so sessions are ready before the open. */
export function startBrokerSessionKeeper(): void {
  if (globalThis.__brokerKeeper) return;
  const lastTry = new Map<BrokerKind, number>();
  const tick = async () => {
    if (!preMarketWindow()) return;
    for (const s of brokerApiStatus()) {
      if (!s.configured || s.connected) continue;
      if (Date.now() - (lastTry.get(s.kind) ?? 0) < RETRY_MS) continue;
      lastTry.set(s.kind, Date.now());
      await loginBroker(s.kind).catch((err) =>
        console.error(`[brokers] pre-market login for ${ADAPTERS[s.kind].label} failed:`, err instanceof Error ? err.message : err),
      );
    }
  };
  globalThis.__brokerKeeper = setInterval(tick, INTERVAL_MS);
  void tick();
}
