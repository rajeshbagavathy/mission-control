"use client";

import { useEffect } from "react";

import { inr, pnlClass } from "@/lib/format";
import { useLiveMtm } from "@/lib/use-live-mtm";
import { cn } from "@/lib/utils";

const STALE_MS = 10_000;

/** Total and per-account MTM in the header, moving with every price tick like AlgoTest's sidebar. */
export function LiveMtmStrip() {
  const live = useLiveMtm();
  const total = live?.total;
  useEffect(() => {
    if (total === undefined) return;
    // Pushes arrive as network events, which background tabs still deliver, so the tab title stays live.
    document.title = `${total >= 0 ? "▲" : "▼"} ${inr(total)} · Mission Control`;
  }, [total]);
  useEffect(() => () => void (document.title = "Mission Control"), []);
  if (!live) return null;
  const fresh = !!live.lastTick && Date.parse(live.asOf) - Date.parse(live.lastTick) < STALE_MS;
  const accounts = live.brokers.filter((b) => b.mtm !== 0);
  return (
    <div
      className="flex items-center gap-3 rounded-md border px-2.5 py-1 text-sm tabular-nums"
      title={live.lastTick ? `Last price tick ${new Date(live.lastTick).toLocaleTimeString("en-IN")}` : "Waiting for price ticks"}
    >
      <span className={cn("size-2 rounded-full", fresh ? "animate-pulse bg-emerald-500" : live.connected ? "bg-amber-500" : "bg-muted-foreground")} />
      <span className="text-muted-foreground">MTM</span>
      <span className={cn("font-semibold", pnlClass(live.total))}>{inr(live.total)}</span>
      {accounts.map((b) => (
        <span key={b.id} className="hidden items-baseline gap-1 xl:flex" title={b.alias}>
          <span className="text-xs text-muted-foreground">{b.alias.split(/[\s-]/)[0]}</span>
          <span className={pnlClass(b.mtm)}>{inr(b.mtm)}</span>
        </span>
      ))}
    </div>
  );
}
