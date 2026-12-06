"use client";

import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { Switch } from "@/components/ui/switch";
import { fetcher, send } from "@/lib/fetcher";
import type { AutoActivationStatus } from "@/lib/server/services/auto-activation";
import { cn } from "@/lib/utils";

/** Auto-activation at a glance on the Summary page, with the switch, so it's obvious when it's off. */
export function AutoActivateStrip({ refresh }: { refresh: boolean }) {
  const { data, mutate } = useSWR<AutoActivationStatus>("/api/auto-activation", fetcher, {
    refreshInterval: refresh ? 30_000 : 0,
    keepPreviousData: true,
  });
  const [saving, setSaving] = useState(false);
  if (!data) return null;

  const on = data.assignments.length > 0;
  const p = data.portfolio;
  const portfolios = data.portfolios;
  const queued = data.queue.filter((q) => q.status === "queued");
  const next = queued[0];
  const warn = !on && !!p && p.pending > 0 && data.windowOpen;

  async function toggle(nextOn: boolean) {
    if (nextOn) {
      if (!portfolios.length) return toast.error("Activate a portfolio first.");
      const ok = window.confirm(
        portfolios.length === 1
          ? `Turn on auto-activation for ${portfolios[0].name} on ${portfolios[0].accounts.map((a) => a.alias).join(", ")}?\n\n` +
              `The app will activate the remaining strategies in AlgoTest (real orders) as slots free up, keeping ${data!.usage.hedgeReserve} slots for hedges.`
          : `Turn on auto-activation for ${portfolios.length} portfolios?\n\n` +
              portfolios.map((x) => `· ${x.name} → ${x.accounts.map((a) => a.alias).join(", ")}`).join("\n") +
              `\n\nThey share the AlgoTest slot pool (earliest entry first), keeping ${data!.usage.hedgeReserve} slots for hedges.`,
      );
      if (!ok) return;
    }
    setSaving(true);
    try {
      if (!nextOn) {
        await send("/api/auto-activation", "POST", { enabled: false });
      } else {
        // Arm every portfolio activated by hand today (multi-portfolio), first with replaceAll.
        for (let i = 0; i < portfolios.length; i++) {
          const x = portfolios[i]!;
          await send("/api/auto-activation", "POST", {
            enabled: true,
            portfolio: x.id.includes(",") ? x.id.split(",")[0] : x.id,
            brokerIds: x.accounts.map((a) => a.id),
            ratios: Object.fromEntries(x.accounts.map((a) => [a.id, a.ratio])),
            hedgeReserve: data!.usage.hedgeReserve,
            replaceAll: i === 0,
          });
        }
      }
      toast.success(nextOn ? "Auto-activation on" : "Auto-activation off");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
      void mutate();
    }
  }

  const label =
    portfolios.length > 1
      ? `${portfolios.length} portfolios · ${p!.activated}/${p!.total} activated`
      : p
        ? `${p.name} · ${p.activated}/${p.total} activated`
        : null;

  return (
    <div
      className={cn(
        "mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border px-3 py-2 text-sm",
        warn && "border-amber-500/60 bg-amber-500/10",
      )}
    >
      <label className="flex items-center gap-2 font-medium">
        <Switch checked={on} disabled={saving || (!on && !p)} onCheckedChange={toggle} aria-label="Auto-activate" />
        Auto-activate {on ? <span className="text-emerald-400">on</span> : <span className={warn ? "text-amber-400" : "text-muted-foreground"}>off</span>}
      </label>
      {label && p ? (
        <Link href={portfolios.length === 1 ? `/activate?portfolio=${portfolios[0]!.id}` : "/activate"} className="text-muted-foreground hover:text-foreground">
          {label}
          {p.pending > 0 && ` · ${p.pending} pending`}
          {p.missed > 0 && ` · ${p.missed} skipped`}
        </Link>
      ) : (
        <span className="text-muted-foreground">No portfolio activated today</span>
      )}
      {on && next && (
        <span className={cn("tabular-nums", next.fits ? "text-muted-foreground" : "text-amber-400")}>
          next: {next.entry} {next.portfolioName ? `(${next.portfolioName})` : ""} · {next.fits ? (next.eta ? `activates ~${next.eta}` : "activating now") : "no slots before entry"}
        </span>
      )}
      {warn && <span className="text-amber-400">pending strategies won&apos;t activate while this is off</span>}
      {!data.windowOpen && <span className="text-muted-foreground">AlgoTest accepts activations 08:00–15:40</span>}
    </div>
  );
}
