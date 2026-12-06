"use client";

import { TriangleAlert } from "lucide-react";
import { useEffect } from "react";
import useSWR from "swr";

import type { StatusResponse } from "@/components/status-bar";
import { fetcher } from "@/lib/fetcher";

const TITLE_BASE = "Mission Control";

/**
 * Full-width critical banner when any market-hours background scheduler stops
 * heartbeating (or the API itself is unreachable). Sticky at the very top of every page.
 */
export function WatcherBanner() {
  const { data, error, isLoading } = useSWR<StatusResponse>("/api/status", fetcher, {
    refreshInterval: 5_000,
    shouldRetryOnError: true,
    errorRetryInterval: 5_000,
  });

  const serverDown = !!error && !data;
  const alerts = data?.watchers?.alerts ?? [];
  const show = serverDown || alerts.length > 0;

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (!show) {
      if (document.title.startsWith("⚠ ")) document.title = TITLE_BASE;
      return;
    }
    const label = serverDown ? "SERVER DOWN" : "WATCHER STOPPED";
    let on = true;
    document.title = `⚠ ${label} · ${TITLE_BASE}`;
    const id = window.setInterval(() => {
      on = !on;
      document.title = on ? `⚠ ${label} · ${TITLE_BASE}` : TITLE_BASE;
    }, 1200);
    return () => {
      window.clearInterval(id);
      if (document.title.startsWith("⚠ ") || document.title === TITLE_BASE) document.title = TITLE_BASE;
    };
  }, [show, serverDown]);

  if (isLoading && !data && !error) return null;
  if (!show) return null;

  return (
    <div
      role="alert"
      className="sticky top-0 z-50 border-b-4 border-red-400 bg-red-700 px-6 py-4 text-white shadow-lg"
    >
      <div className="flex items-start gap-3">
        <TriangleAlert className="mt-0.5 size-8 shrink-0 animate-pulse text-red-100" />
        <div className="min-w-0 flex-1">
          <p className="text-xl font-bold tracking-tight">
            {serverDown
              ? "Mission Control server is not responding"
              : alerts.length === 1
                ? "Background scheduler stopped"
                : `${alerts.length} background schedulers stopped`}
          </p>
          <p className="mt-1 text-sm text-red-100">
            {serverDown
              ? "Auto-activation, margin retries, and hedge placement are not running. Restart `next dev` (or the app process) immediately — open slots will not fill until it is back."
              : "These loops fill AlgoTest slots, retry margin rejections, and place hedges. Until they tick again, afternoon entries can be missed (as with Indra/Saranya today)."}
          </p>
          {!serverDown && (
            <ul className="mt-3 flex flex-col gap-2">
              {alerts.map((a) => (
                <li key={`${a.id}-${a.severity}`} className="rounded-md border border-red-400/50 bg-red-900/50 px-3 py-2">
                  <p className="font-semibold">{a.label}</p>
                  <p className="text-sm text-red-100">{a.message}</p>
                  {a.lastBeatAt && (
                    <p className="mt-1 font-mono text-xs text-red-200">
                      Last beat {new Date(a.lastBeatAt).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour12: false })} IST
                      {a.lastDetail ? ` · ${a.lastDetail}` : ""}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs font-medium text-red-100">
            Action: confirm the Next.js process is running on port 3000, then refresh. If the banner stays, restart the app.
          </p>
        </div>
      </div>
    </div>
  );
}
