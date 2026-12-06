"use client";

import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fetcher, send } from "@/lib/fetcher";
import { clock } from "@/lib/format";
import type { AutoActivationStatus, QueueItem } from "@/lib/server/services/auto-activation";
import { cn } from "@/lib/utils";

const DEFAULT_RESERVE = 9;

interface Props {
  portfolioId: string;
  portfolioName: string;
  accounts: { id: string; alias: string; ratio: number }[];
}

/** Status + queue after Activate. Auto-activate turns on with Activate — switch is mainly to turn this portfolio off. */
export function AutoActivateCard({ portfolioId, portfolioName, accounts }: Props) {
  const [reserve, setReserve] = useState(DEFAULT_RESERVE);
  const [saving, setSaving] = useState(false);

  const params = new URLSearchParams({ portfolio: portfolioId, brokers: accounts.map((a) => a.id).join(","), reserve: String(reserve) });
  for (const a of accounts) params.set(`ratio.${a.id}`, String(a.ratio));
  const { data, error, mutate } = useSWR<AutoActivationStatus>(`/api/auto-activation?${params}`, fetcher, {
    refreshInterval: 20_000,
    keepPreviousData: true,
  });

  const assignment = data?.assignments.find((a) => a.portfolioId === portfolioId) ?? null;
  const on = !!assignment;
  const others = data?.assignments.filter((a) => a.portfolioId !== portfolioId) ?? [];
  const u = data?.usage;
  const queued = data?.queue.filter((q) => q.status === "queued") ?? [];
  const wontFit = queued.filter((q) => !q.fits);
  const multi = new Set(data?.queue.map((q) => q.portfolioId)).size > 1;
  const thisProgress = data?.portfolios.find((p) => p.id === portfolioId);
  const assignedLabel =
    thisProgress?.accounts.map((a) => a.alias).join(", ") ||
    assignment?.brokerIds.map((id) => accounts.find((a) => a.id === id)?.alias ?? id.slice(-6)).join(", ");

  async function toggle(next: boolean) {
    if (next) {
      if (!accounts.length) return toast.error("Select the accounts above, then Activate — or turn this on after selecting accounts.");
      const ok = window.confirm(
        `Turn on auto-activation for ${portfolioName} on ${accounts.map((a) => a.alias).join(", ")}?\n\n` +
          `Usually this happens automatically when you press Activate above.` +
          (others.length ? `\n\nOther queues stay on: ${others.map((a) => a.portfolioName).join(", ")}.` : ""),
      );
      if (!ok) return;
    } else {
      const ok = window.confirm(`Turn off auto-activation for ${portfolioName}? Remaining strategies in this portfolio will not be activated.`);
      if (!ok) return;
    }
    setSaving(true);
    try {
      const body = next
        ? {
            enabled: true,
            portfolio: portfolioId,
            brokerIds: accounts.map((a) => a.id),
            ratios: Object.fromEntries(accounts.map((a) => [a.id, a.ratio])),
            hedgeReserve: reserve,
          }
        : { enabled: false, portfolio: portfolioId };
      await send("/api/auto-activation", "POST", body);
      toast.success(next ? `Auto-activation on for ${portfolioName}` : `Auto-activation off for ${portfolioName}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
      mutate();
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2">
            Auto-activate
            {on ? <Badge className="bg-emerald-600 text-white">on</Badge> : <Badge variant="outline">off until Activate</Badge>}
            {others.length > 0 && (
              <Badge variant="outline" className="text-sky-400">
                +{others.length} other portfolio{others.length > 1 ? "s" : ""}
              </Badge>
            )}
          </CardTitle>
          <CardDescription className="mt-1 max-w-3xl">
            Turns on automatically when you Activate above. Each portfolio link → the accounts you selected; different links can run on
            different accounts and share the AlgoTest slot pool (earliest entry first). Switch off only if you want to stop this portfolio&apos;s
            queue.
          </CardDescription>
        </div>
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <Label htmlFor="hedge-reserve" className="text-sm font-normal whitespace-nowrap">
              Keep for hedges
            </Label>
            <Input
              id="hedge-reserve"
              type="number"
              min={0}
              max={30}
              className="h-8 w-16"
              value={data?.hedgeReserve ?? reserve}
              disabled={on || others.length > 0}
              onChange={(e) => setReserve(Math.max(0, Math.min(30, Math.round(Number(e.target.value) || 0))))}
            />
          </div>
          <Switch checked={on} disabled={saving || (!on && !accounts.length)} onCheckedChange={toggle} aria-label="Auto-activate" />
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        {error && <p className="text-rose-400">{error instanceof Error ? error.message : String(error)}</p>}
        {on && assignedLabel && (
          <p className="text-emerald-400">
            Queued for {portfolioName} on {assignedLabel}
          </p>
        )}
        {u && (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <span>
                <span className="text-muted-foreground">Plan </span>
                <span className="font-medium tabular-nums">{u.limit ?? "?"}</span>
                <span className="text-muted-foreground"> live executions at once</span>
                {u.planExpires && <span className="text-muted-foreground"> · renews {u.planExpires.slice(0, 10)}</span>}
              </span>
              <span className="tabular-nums">
                {u.active} active{u.activeHedges ? ` (${u.activeHedges} hedge)` : ""}
              </span>
              <span className="tabular-nums text-muted-foreground">
                {u.hedgeReserveLeft} kept for hedges{u.hedgesToday ? ` (${u.hedgesToday} of ${u.hedgeReserve} used)` : ""}
              </span>
              <span className={cn("font-medium tabular-nums", u.free ? "text-emerald-400" : "text-amber-400")}>{u.free} free for strategies</span>
            </div>
            {u.limit ? (
              <div className="flex h-2 overflow-hidden rounded-full bg-muted">
                <div className="bg-sky-500" style={{ width: `${(100 * (u.active - u.activeHedges)) / u.limit}%` }} />
                <div className="bg-violet-500" style={{ width: `${(100 * u.activeHedges) / u.limit}%` }} />
                <div className="bg-violet-500/30" style={{ width: `${(100 * u.hedgeReserveLeft) / u.limit}%` }} />
              </div>
            ) : null}
          </div>
        )}

        {others.length > 0 && (
          <p className="text-sky-400">
            Also running:{" "}
            {others.map((a) => `${a.portfolioName} (${a.brokerIds.length} account${a.brokerIds.length > 1 ? "s" : ""})`).join(" · ")}
          </p>
        )}
        {!on && <p className="text-muted-foreground">Press Activate above — auto-activate will turn on for the selected accounts.</p>}

        {!!data?.queue.length && (
          <>
            <p className="text-muted-foreground">
              {queued.length} strateg{queued.length === 1 ? "y" : "ies"} waiting ({queued.reduce((n, q) => n + q.slots, 0)} slots)
              {wontFit.length > 0 && (
                <span className="text-amber-400">
                  {" "}
                  · {wontFit.length} won&apos;t get slots before their entry at scheduled exits (they may if a strategy stops out early)
                </span>
              )}
            </p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Entry</TableHead>
                  {multi && <TableHead>Portfolio</TableHead>}
                  <TableHead>Strategy</TableHead>
                  <TableHead>Accounts</TableHead>
                  <TableHead className="text-right">Slots</TableHead>
                  <TableHead>Activates</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.queue.map((q) => (
                  <TableRow
                    key={`${q.portfolioId}|${q.strategyId}`}
                    className={cn(q.status !== "queued" && "text-muted-foreground", q.portfolioId === portfolioId && on && "bg-emerald-500/5")}
                  >
                    <TableCell className="font-mono tabular-nums">
                      {q.entry}
                      <span className="text-muted-foreground"> - {q.exit}</span>
                    </TableCell>
                    {multi && (
                      <TableCell className="max-w-40 truncate text-xs" title={q.portfolioName}>
                        {q.portfolioName}
                      </TableCell>
                    )}
                    <TableCell className="max-w-96 truncate font-mono text-xs" title={q.name}>
                      <Badge variant="outline" className="mr-2">
                        {q.underlying}
                      </Badge>
                      {q.name}
                    </TableCell>
                    <TableCell className="max-w-48 truncate text-xs text-muted-foreground" title={q.accountAliases.join(", ")}>
                      {q.accountAliases.map((a) => a.split(/[\s-]/)[0]).join(", ")}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{q.slots}</TableCell>
                    <TableCell>
                      <When item={q} on={on && q.portfolioId === portfolioId} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </>
        )}

        {!!data?.events.length && (
          <div className="flex flex-col gap-1">
            <p className="font-medium">Today</p>
            <ul className="flex flex-col gap-0.5 text-xs">
              {data.events.slice(0, 15).map((e) => (
                <li
                  key={e.at + e.message}
                  className={cn(e.level === "error" ? "text-rose-400" : e.level === "warn" ? "text-amber-400" : "text-muted-foreground")}
                >
                  <span className="tabular-nums">{clock(e.at)}</span> {e.message}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function When({ item: q, on }: { item: QueueItem; on: boolean }) {
  if (q.status === "missed") return <span className="text-amber-400">entry passed - skipped</span>;
  if (q.status === "gave-up") return <span className="text-rose-400">failed twice - activate by hand</span>;
  if (!q.fits) return <span className="text-amber-400">no slots before entry{q.eta ? ` (~${q.eta})` : ""}</span>;
  if (!q.eta) return <span className="text-emerald-400">{on ? "next check" : "now"}</span>;
  return <span className="tabular-nums">~{q.eta}</span>;
}
