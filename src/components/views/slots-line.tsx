"use client";

import Link from "next/link";
import useSWR from "swr";

import { fetcher } from "@/lib/fetcher";
import type { AutoActivationStatus } from "@/lib/server/services/auto-activation";

/** One line for the margin tile: AlgoTest live-execution slots in use and how far today's portfolio is activated. */
export function SlotsLine({ refresh }: { refresh: boolean }) {
  const { data } = useSWR<AutoActivationStatus>("/api/auto-activation", fetcher, {
    refreshInterval: refresh ? 30_000 : 0,
    keepPreviousData: true,
  });
  const u = data?.usage;
  if (!data || !u?.limit) return null;
  const p = data.portfolio;
  const next = data.queue.find((q) => q.status === "queued");
  const autoOn = data.assignments.length > 0;
  const title = [
    `AlgoTest plan: ${u.limit} live executions at once (renews ${u.planExpires?.slice(0, 10) ?? "?"})`,
    `${u.active - u.activeHedges} strategies + ${u.activeHedges} hedges active, ${u.hedgeReserveLeft} kept for hedges, ${u.free} free`,
    p && `${p.name}: ${p.activated} of ${p.total} activated, ${p.pending} pending${p.missed ? `, ${p.missed} skipped` : ""}`,
    next &&
      `Next: ${next.entry} entry (${next.slots} slots${next.portfolioName ? `, ${next.portfolioName}` : ""}) ${next.fits ? (next.eta ? `~${next.eta}` : "now") : "won't fit before entry"}`,
    `Auto-activate ${autoOn ? `on (${data.assignments.length} portfolio${data.assignments.length > 1 ? "s" : ""})` : "off"}`,
  ]
    .filter(Boolean)
    .join("\n");

  const href = data.portfolios.length === 1 ? `/activate?portfolio=${data.portfolios[0]!.id}` : p && !p.id.includes(",") ? `/activate?portfolio=${p.id}` : "/activate";

  return (
    <Link href={href} title={title} className="block hover:text-foreground">
      slots {u.active}/{u.limit}
      {p && (
        <>
          {" "}
          · activated {p.activated}/{p.total}
          {p.pending > 0 && ` · ${p.pending} pending`}
        </>
      )}
      {autoOn && <span className="ml-1 text-emerald-400">· auto</span>}
    </Link>
  );
}
