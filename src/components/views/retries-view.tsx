"use client";

import { AlertTriangle, CheckCircle2, FlaskConical, RefreshCw, Zap } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { ErrorNote, PageHeader } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fetcher, send } from "@/lib/fetcher";
import { clock, inr } from "@/lib/format";
import type { MarginIncident } from "@/lib/server/services/margin-retry";
import { cn } from "@/lib/utils";

interface RetryResponse {
  date: string;
  autoRetry: boolean;
  buffer: number;
  scannedAt: string;
  incidents: MarginIncident[];
}

const DECISION: Record<MarginIncident["decision"], { label: string; className: string }> = {
  retry: { label: "Would retry", className: "border-emerald-500/40 text-emerald-400" },
  "blocked-hedge-first": { label: "Blocked - capacity first", className: "border-sky-500/40 text-sky-400" },
  "blocked-open-legs": { label: "Blocked - open legs", className: "border-rose-500/40 text-rose-400" },
  "strategy-exited": { label: "Strategy carried on", className: "border-muted-foreground/40 text-muted-foreground" },
  "still-running": { label: "Still running", className: "border-amber-500/40 text-amber-400" },
  "nothing-fits": { label: "Nothing fits", className: "border-amber-500/40 text-amber-400" },
  "sizing-failed": { label: "Sizing failed", className: "border-amber-500/40 text-amber-400" },
};

const istToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

export function RetriesView() {
  const [date, setDate] = useState(istToday);
  const [rescanning, setRescanning] = useState(false);
  const key = `/api/margin-retry?date=${date}`;
  const { data, error, isLoading, mutate } = useSWR<RetryResponse>(key, fetcher, {
    refreshInterval: date === istToday() ? 20_000 : 0,
    keepPreviousData: true,
  });

  const [toggling, setToggling] = useState(false);
  async function setAuto(on: boolean) {
    setToggling(true);
    try {
      await send("/api/settings", "PUT", { autoMarginRetry: on });
      toast.success(on ? "Auto retry on" : "Auto retry off");
      await mutate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setToggling(false);
    }
  }

  async function rescan() {
    setRescanning(true);
    try {
      await mutate(fetcher<RetryResponse>(`${key}&force=1`), { revalidate: false });
    } finally {
      setRescanning(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Margin retries"
        description="Strategies the broker rejected for margin. Capacity ladder: hedges and early-close first, then full-lot retry when possible; lot cut only last."
      >
        <Input type="date" className="h-8 w-40" value={date} max={istToday()} onChange={(e) => e.target.value && setDate(e.target.value)} />
        <Button variant="outline" size="sm" onClick={rescan} disabled={rescanning}>
          <RefreshCw className={cn(rescanning && "animate-spin")} />
          Rescan
        </Button>
      </PageHeader>

      <div
        className={cn(
          "mb-4 flex items-start gap-3 rounded-lg border px-4 py-3 text-sm",
          data?.autoRetry ? "border-emerald-500/30 bg-emerald-500/10" : "border-sky-500/30 bg-sky-500/10",
        )}
      >
        {data?.autoRetry ? <Zap className="mt-0.5 size-4 shrink-0 text-emerald-400" /> : <FlaskConical className="mt-0.5 size-4 shrink-0 text-sky-400" />}
        <div className="flex-1">
          {data?.autoRetry ? (
            <>
              <span className="font-medium text-emerald-300">Auto retry on</span> for the 5paisa XTS, Xstream and Firstock accounts.
              While the market is open the server checks every 20 seconds for margin rejections, re-sizes to{" "}
              {Math.round((data.buffer ?? 0.9) * 100)}% of live free margin and re-activates the strategy on that account: one account at a
              time, within 10 minutes of the rejection, not within 15 minutes of exit, re-sizing smaller each time a retry is
              rejected again until even 1 lot doesn&apos;t fit, and never if you already retried it. Lot cuts wait until that
              account&apos;s hedge buys are fully placed (limit reached or hedges stopped).
            </>
          ) : (
            <>
              <span className="font-medium text-sky-300">Auto retry off.</span> Margin rejections are still detected and sized, but
              nothing is changed in AlgoTest.
            </>
          )}
        </div>
        <Switch checked={!!data?.autoRetry} disabled={!data || toggling} onCheckedChange={setAuto} aria-label="Auto retry" />
      </div>
      <ErrorNote error={error} />

      {isLoading ? (
        <Skeleton className="h-64 w-full rounded-xl" />
      ) : !data?.incidents.length ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 py-12 text-sm text-muted-foreground">
            <CheckCircle2 className="size-6 text-emerald-500" />
            No margin rejections on {data?.date ?? date}.
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-4">
          {data.incidents.map((i) => (
            <IncidentCard key={i.executionId} incident={i} />
          ))}
        </div>
      )}
    </>
  );
}

function IncidentCard({ incident: i }: { incident: MarginIncident }) {
  const d = DECISION[i.decision];
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <CardTitle className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm tabular-nums text-muted-foreground">{i.rejectedAt}</span>
            <span className="truncate font-mono text-sm">{i.name}</span>
          </CardTitle>
          <CardDescription className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary">{i.brokerAlias}</Badge>
            <Badge variant="outline">{i.ticker}</Badge>
            <Badge variant="outline">AlgoTest: {i.status}</Badge>
            <Badge variant="outline">
              Auto Sq Off on Margin Error: {i.autoSquareOff.enabled === null ? "?" : i.autoSquareOff.enabled ? "on" : "off"}
              {i.autoSquareOff.enabled && !i.autoSquareOff.attempted && i.partialFill && " (not attempted)"}
            </Badge>
          </CardDescription>
        </div>
        <Badge variant="outline" className={cn("text-sm", d.className)}>
          {d.label}
          {i.decision === "retry" &&
            (i.proposedMultiplier >= i.multiplier
              ? ` · full ${i.multiplier} lots`
              : ` · ${i.multiplier} → ${i.proposedMultiplier} lots`)}
        </Badge>
      </CardHeader>
      <CardContent className="grid gap-4 lg:grid-cols-[1.1fr_1fr]">
        <div className="flex flex-col gap-3">
          {i.openNakedLegs > 0 && (
            <div className="flex items-center gap-2 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
              <AlertTriangle className="size-4" />
              {i.openNakedLegs} leg{i.openNakedLegs > 1 ? "s are" : " is"} still open at the broker - act now.
            </div>
          )}
          <p className="text-sm">{i.reason}</p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Leg</TableHead>
                <TableHead>Side</TableHead>
                <TableHead className="text-right">Qty</TableHead>
                <TableHead>Entry</TableHead>
                <TableHead>Exit</TableHead>
                <TableHead className="text-right">Broker qty</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {i.legs.map((l) => (
                <TableRow key={l.symbol}>
                  <TableCell className="font-mono text-xs">{l.symbol}</TableCell>
                  <TableCell className={l.side === "SELL" ? "text-rose-400" : "text-emerald-400"}>{l.side}</TableCell>
                  <TableCell className="text-right tabular-nums">{l.qty}</TableCell>
                  <TableCell>
                    <Badge variant="outline" className={l.state === "rejected" ? "text-rose-400" : l.state === "filled" ? "text-emerald-400" : ""}>
                      {l.state}
                    </Badge>
                  </TableCell>
                  <TableCell className={cn(l.state === "filled" && !l.exited && "text-rose-400")}>
                    {l.state !== "filled" ? "—" : l.exited ? "exited" : l.openNow ? "OPEN" : "never exited"}
                  </TableCell>
                  <TableCell
                    className={cn("text-right tabular-nums", l.brokerQty && l.brokerQty !== (l.othersQty ?? 0) && "text-amber-400")}
                    title="Net quantity the broker's API reports for this contract across all strategies, and how much of it the account's other open strategies hold"
                  >
                    {l.brokerQty ?? "—"}
                    {l.brokerQty !== null && l.othersQty ? (
                      <span className="ml-1 text-xs text-muted-foreground">(others {l.othersQty})</span>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {i.autoRetry && (
            <p className={cn("text-sm", i.autoRetry.ok ? "text-emerald-400" : "text-amber-400")}>
              {i.autoRetry.ok
                ? `Auto-retried at ${clock(i.autoRetry.at)} with ${i.autoRetry.lots} lots.`
                : i.autoRetry.lots
                  ? `Auto retry with ${i.autoRetry.lots} lots failed at ${clock(i.autoRetry.at)}: ${i.autoRetry.error}`
                  : i.autoRetry.error}
            </p>
          )}
          {i.manualRetry && (
            <p className="text-sm text-muted-foreground">
              {i.autoRetry?.ok ? "Running" : "Retried manually"} at {i.manualRetry.createdAt} as{" "}
              <span className="font-mono text-xs">{i.manualRetry.name}</span> with multiplier {i.manualRetry.multiplier ?? "?"} (
              {i.manualRetry.status}).
            </p>
          )}
          {i.capacityTrail && i.capacityTrail.length > 0 && (
            <div className="flex flex-col gap-1 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
              <p className="text-xs font-medium text-muted-foreground">Capacity trail</p>
              {[...i.capacityTrail].reverse().map((t) => (
                <div key={`${t.at}-${t.step}-${t.detail}`} className="text-xs text-muted-foreground">
                  <span className="tabular-nums">{clock(t.at)}</span>{" "}
                  <span className="text-foreground/80">{t.step}</span> · {t.detail}
                  {t.released != null && (
                    <span className={cn("ml-1 tabular-nums", t.released >= 0 ? "text-emerald-400" : "text-rose-400")}>
                      released {inr(t.released)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-3 text-sm">
          <div className="grid grid-cols-2 gap-x-4 gap-y-1">
            <span className="text-muted-foreground">Broker: required</span>
            <span className="text-right tabular-nums">{i.brokerRequired ? inr(i.brokerRequired) : "not quoted"}</span>
            <span className="text-muted-foreground">Broker: available at rejection</span>
            <span className="text-right tabular-nums">{i.brokerRequired ? inr(i.brokerAvailable) : "not quoted"}</span>
            <span className="text-muted-foreground">
              Free margin now{i.liveFunds?.source === "algotest" ? " (via AlgoTest)" : i.liveFunds ? " (broker API)" : ""}
            </span>
            <span className="text-right tabular-nums" title={i.liveFundsError ?? undefined}>
              {i.liveFunds ? (
                <>
                  {inr(i.liveFunds.available)} <span className="text-xs text-muted-foreground">@ {clock(i.liveFunds.fetchedAt)}</span>
                </>
              ) : (
                <span className="text-muted-foreground">{i.liveFundsError ? "unavailable" : "—"}</span>
              )}
            </span>
            <span className="text-muted-foreground">
              Budget ({Math.round((i.sizing.budget / (i.liveFunds && i.sizing.basis !== "rejection-message" ? i.liveFunds.available : i.brokerAvailable)) * 100)}% of{" "}
              {i.sizing.basis === "broker-api" ? "broker API" : i.sizing.basis === "algotest" ? "free margin via AlgoTest" : "rejection figure"})
            </span>
            <span className="text-right tabular-nums">{inr(i.sizing.budget)}</span>
            <span className="text-muted-foreground">Scaled by broker figures (only if the calculator fails)</span>
            <span className="text-right tabular-nums">{i.sizing.brokerScaled} lots</span>
            <span className="text-muted-foreground">AlgoTest margin calculator</span>
            <span className="text-right tabular-nums">{i.sizing.error ? "failed" : `${i.sizing.calcFit} lots`}</span>
          </div>
          {i.sizing.checks.length > 0 && (
            <div className="rounded-md border px-3 py-2">
              <div className="mb-1 text-xs text-muted-foreground">Extra margin needed on top of positions already open</div>
              {i.sizing.checks.map((c) => (
                <div key={c.multiplier} className="flex justify-between tabular-nums">
                  <span>{c.multiplier} lots</span>
                  <span className={c.fits ? "text-emerald-400" : "text-muted-foreground line-through"}>{inr(c.incremental)}</span>
                </div>
              ))}
            </div>
          )}
          {i.dryRunActions.length > 0 && !i.autoRetry && !i.manualRetry && (
            <div className="rounded-md border border-dashed px-3 py-2">
              <div className="mb-1 text-xs text-muted-foreground">Retry plan</div>
              <ol className="list-decimal space-y-1 pl-4">
                {i.dryRunActions.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ol>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
