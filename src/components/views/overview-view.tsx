"use client";

import { AlertTriangle, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts";
import useSWR from "swr";

import { BrokerFilter } from "@/components/broker-filter";
import { ChartTip } from "@/components/chart-tip";
import { ErrorNote, Kpi, PageHeader } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { fetcher } from "@/lib/fetcher";
import { BROKER_COLORS, clock, inr, inrCompact, pct, pnlClass } from "@/lib/format";
import type { BrokerSummary, Overview } from "@/lib/server/services/overview";
import { cn } from "@/lib/utils";

export const STATUS_STYLE: Record<string, string> = {
  Running: "border-sky-500/40 text-sky-400",
  Live: "border-sky-500/40 text-sky-400",
  Error: "border-rose-500/40 text-rose-400",
  Stopped: "border-amber-500/40 text-amber-400",
  SquaredOff: "text-muted-foreground",
};

export function OverviewView() {
  const { data, error, isLoading, isValidating, mutate } = useSWR<Overview>("/api/overview", fetcher, {
    refreshInterval: (d) => (d?.marketOpen ? 10_000 : 120_000),
    keepPreviousData: true,
  });
  const [brokerFilter, setBrokerFilter] = useState<string[]>([]);

  const brokers = useMemo(() => data?.brokers ?? [], [data?.brokers]);
  const colorOf = useMemo(() => new Map(brokers.map((b, i) => [b.id, BROKER_COLORS[i % BROKER_COLORS.length]])), [brokers]);
  const aliasOf = useMemo(() => new Map(brokers.map((b) => [b.id, b.alias])), [brokers]);

  const totals = useMemo(() => {
    const allocated = brokers.reduce((s, b) => s + (b.allocated ?? 0), 0);
    const blocked = brokers.reduce((s, b) => s + (b.brokerUsed ?? b.blocked.total), 0);
    const peakCombined = Math.max(
      blocked,
      ...(data?.timeline ?? []).map((p) => Object.values(p.blocked).reduce((s, v) => s + v, 0)),
    );
    return {
      allocated,
      blocked,
      peakCombined,
      pnl: brokers.reduce((s, b) => s + b.mtm, 0),
      realized: brokers.reduce((s, b) => s + b.realized, 0),
      openLegs: brokers.reduce((s, b) => s + b.openLegs, 0),
      orphanLegs: brokers.reduce((s, b) => s + b.orphanLegs, 0),
      executions: brokers.reduce((s, b) => s + b.executionsToday, 0),
      errors: brokers.reduce((s, b) => s + b.errorsToday, 0),
    };
  }, [brokers, data?.timeline]);

  return (
    <>
      <PageHeader
        title="Capital utilization"
        description={
          data ? `Margin blocked vs capital per broker · prices ${data.priceSource} · updated ${clock(data.asOf)}` : "Loading live state…"
        }
      >
        <Button variant="outline" size="sm" onClick={() => mutate()} disabled={isValidating}>
          <RefreshCw className={cn(isValidating && "animate-spin")} />
          Refresh
        </Button>
      </PageHeader>
      <ErrorNote error={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi loading={isLoading} label="Total capital" value={inrCompact(totals.allocated)} sub={`${brokers.length} broker accounts`} />
        <Kpi
          loading={isLoading}
          label="Margin used now"
          value={inrCompact(totals.blocked)}
          sub={totals.allocated ? `${pct((totals.blocked / totals.allocated) * 100)} of capital` : undefined}
        />
        <Kpi
          loading={isLoading}
          label="Peak blocked today"
          value={inrCompact(totals.peakCombined)}
          sub={totals.allocated ? `${pct((totals.peakCombined / totals.allocated) * 100)} of capital` : undefined}
        />
        <Kpi loading={isLoading} label="P&L today" value={inr(totals.pnl)} valueClassName={pnlClass(totals.pnl)} sub={`booked ${inr(totals.realized)}`} />
        <Kpi
          loading={isLoading}
          label="Open legs"
          value={totals.openLegs}
          sub={totals.orphanLegs ? `${totals.orphanLegs} unmanaged (errored strategy)` : "all managed by AlgoTest"}
          valueClassName={totals.orphanLegs ? "text-amber-400" : undefined}
        />
        <Kpi
          loading={isLoading}
          label="Executions today"
          value={totals.executions}
          sub={`${totals.errors} errored`}
          valueClassName={totals.errors ? "text-amber-400" : undefined}
        />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        {isLoading
          ? [0, 1, 2].map((i) => <Skeleton key={i} className="h-72 rounded-xl" />)
          : brokers.map((b) => <BrokerCard key={b.id} broker={b} color={colorOf.get(b.id)!} />)}
      </div>

      {data && <ReconciliationCard data={data.reconciliation} colorOf={colorOf} />}

      <Card className="mt-4">
        <CardHeader>
          <CardTitle>Intraday utilization</CardTitle>
          <CardDescription>
            Margin blocked as % of capital, rebuilt every 5 minutes from fill times using AlgoTest&apos;s SPAN + exposure calculator
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data && data.timeline.length ? (
            <UtilizationChart data={data} colorOf={colorOf} />
          ) : (
            <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
              {isLoading ? <Skeleton className="h-64 w-full" /> : "No positions taken yet today"}
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>Today&apos;s executions</CardTitle>
            <CardDescription>P&L includes open legs marked to market</CardDescription>
          </div>
          <BrokerFilter brokers={brokers} value={brokerFilter} onChange={setBrokerFilter} />
        </CardHeader>
        <CardContent>
          <ExecutionsTable
            rows={(data?.executions ?? []).filter((e) => !brokerFilter.length || brokerFilter.includes(e.brokerId))}
            aliasOf={aliasOf}
            colorOf={colorOf}
          />
        </CardContent>
      </Card>
    </>
  );
}

export function UtilBar({ now, peak, color }: { now: number | null; peak: number | null; color: string }) {
  return (
    <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full transition-all" style={{ width: `${Math.min(100, now ?? 0)}%`, background: color }} />
      {peak !== null && peak > 0 && (
        <div className="absolute inset-y-0 w-0.5 bg-foreground/70" style={{ left: `${Math.min(99.5, peak)}%` }} title={`Peak ${pct(peak)}`} />
      )}
    </div>
  );
}

function Row({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <div className="flex items-center justify-between gap-2 text-sm">
      {hint ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="cursor-help text-muted-foreground underline decoration-dotted underline-offset-4">{label}</span>
          </TooltipTrigger>
          <TooltipContent className="max-w-72">{hint}</TooltipContent>
        </Tooltip>
      ) : (
        <span className="text-muted-foreground">{label}</span>
      )}
      <span className="tabular-nums">{children}</span>
    </div>
  );
}

function BrokerCard({ broker: b, color }: { broker: BrokerSummary; color: string }) {
  const capitalHint =
    b.allocationSource === "manual"
      ? "Set manually in Settings."
      : b.allocationSource === "broker"
        ? b.availableSource === "algotest"
          ? `Free margin (${inr(b.available)}, AlgoTest's live broker query at ${clock(b.availableUpdatedAt)}) plus calculated blocked margin (${inr(b.blocked.total)}). Override in Settings.`
          : `Free margin (${inr(b.available)}) plus margin in use (${inr(b.brokerUsed ?? b.blocked.total)}), from the broker API at ${clock(b.availableUpdatedAt)}. Override in Settings.`
        : "No live free margin - log in to the broker API from Settings, or set an allocation there.";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <span className="size-2.5 rounded-full" style={{ background: color }} />
          {b.alias}
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{b.brokerType}</Badge>
          <Badge variant="outline" className={b.brokerLoggedIn ? "text-emerald-400" : "text-muted-foreground"}>
            {b.brokerLoggedIn ? "AlgoTest logged in" : "AlgoTest logged out"}
          </Badge>
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge variant="outline" className={cn("cursor-help", b.brokerApi.ok ? "text-emerald-400" : "text-amber-400")}>
                {b.brokerApi.ok ? "broker API live" : "broker API off"}
              </Badge>
            </TooltipTrigger>
            <TooltipContent className="max-w-80">{b.brokerApi.error ?? "Funds and positions come straight from the broker."}</TooltipContent>
          </Tooltip>
          {b.orphanLegs > 0 && (
            <Badge variant="outline" className="gap-1 border-amber-500/40 text-amber-400">
              <AlertTriangle className="size-3" />
              {b.orphanLegs} unmanaged leg{b.orphanLegs > 1 ? "s" : ""}
            </Badge>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div>
          <div className="mb-1.5 flex items-baseline justify-between">
            <span className="text-3xl font-semibold tabular-nums">{pct(b.utilizationPct)}</span>
            <span className="text-xs text-muted-foreground">peak {pct(b.peakUtilizationPct)}</span>
          </div>
          <UtilBar now={b.utilizationPct} peak={b.peakUtilizationPct} color={color} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Row label="Capital" hint={capitalHint}>
            {inr(b.allocated)}
            {b.allocationSource === "manual" && <span className="ml-1 text-xs text-muted-foreground">(manual)</span>}
          </Row>
          <Row label="Margin used (broker)" hint="Margin in use as reported by the broker's API.">
            {inr(b.brokerUsed)}
          </Row>
          <Row
            label="Blocked (calculated)"
            hint={`AlgoTest calculator on the open legs: SPAN ${inr(b.blocked.span)} + exposure ${inr(b.blocked.exposure)}; long option premium ${inr(b.blocked.longPremium)}`}
          >
            {inr(b.blocked.total)}
          </Row>
          <Row label="Peak used">{inr(b.peakBlocked)}</Row>
          <Row
            label={b.availableSource === "algotest" ? "Free margin (via AlgoTest)" : "Free margin (broker)"}
            hint={
              b.availableSource === "algotest"
                ? "Temporary: AlgoTest asks the broker live for free margin because the broker API isn't connected. Refreshed every 15 seconds at most."
                : "Live from the broker's API, refreshed every 15 seconds at most."
            }
          >
            {inr(b.available)} <span className="text-xs text-muted-foreground">@ {clock(b.availableUpdatedAt)}</span>
          </Row>
          <Row label="P&L today">
            <span className={pnlClass(b.mtm)}>{inr(b.mtm)}</span>
            <span className="ml-1 text-xs text-muted-foreground">booked {inr(b.realized)}</span>
          </Row>
          <Row label="Open legs / active">
            {b.openLegs} / {b.activeExecutions}
          </Row>
          <Row label="Executions today">
            {b.executionsToday}
            {b.errorsToday > 0 && <span className="ml-1 text-xs text-amber-400">({b.errorsToday} errored)</span>}
          </Row>
          {(b.riskLimits.stopLoss || b.riskLimits.target) && (
            <Row label="Account SL / target">
              {inr(b.riskLimits.stopLoss)} / {inr(b.riskLimits.target)}
            </Row>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function ReconciliationCard({ data, colorOf }: { data: Overview["reconciliation"]; colorOf: Map<string, string> }) {
  const rows = data.flatMap((r) => r.mismatches.map((m) => ({ ...m, brokerId: r.brokerId, alias: r.alias })));
  const errors = data.filter((r) => r.enabled && r.error);
  const checked = data.filter((r) => r.enabled && !r.error);
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Broker positions vs AlgoTest
          {rows.some((r) => r.confirmed) ? (
            <Badge variant="outline" className="border-rose-500/50 text-rose-400">
              {rows.filter((r) => r.confirmed).length} mismatch{rows.filter((r) => r.confirmed).length > 1 ? "es" : ""}
            </Badge>
          ) : checked.length ? (
            <Badge variant="outline" className="text-emerald-400">
              in sync
            </Badge>
          ) : null}
        </CardTitle>
        <CardDescription>
          F&O net quantity per contract from each broker&apos;s API against the legs AlgoTest holds open. A difference that lasts over a
          minute is flagged - typically a leg left behind by a rejected or errored strategy.
        </CardDescription>
        <CardAction>
          <Button variant="outline" size="sm" asChild>
            <Link href="/positions">All positions</Link>
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {rows.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Broker</TableHead>
                <TableHead>Contract</TableHead>
                <TableHead className="text-right">AlgoTest qty</TableHead>
                <TableHead className="text-right">Broker qty</TableHead>
                <TableHead>Since</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={`${r.brokerId}|${r.key}`} className={cn(!r.confirmed && "opacity-60")}>
                  <TableCell>
                    <span className="flex items-center gap-1.5">
                      <span className="size-2 rounded-full" style={{ background: colorOf.get(r.brokerId) }} />
                      {r.alias}
                    </span>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{r.symbol}</TableCell>
                  <TableCell className="text-right tabular-nums">{r.algotestQty}</TableCell>
                  <TableCell className={cn("text-right tabular-nums", r.confirmed && "text-rose-400")}>{r.brokerQty}</TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">
                    {clock(r.firstSeen)}
                    {!r.confirmed && " (settling)"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {!rows.length && checked.length > 0 && (
          <p className="text-sm text-muted-foreground">
            {checked.map((r) => r.alias).join(", ")}: every broker position matches AlgoTest.
          </p>
        )}
        {errors.map((r) => (
          <p key={r.brokerId} className="text-sm text-amber-400">
            {r.alias}: {r.error}
          </p>
        ))}
      </CardContent>
    </Card>
  );
}

export function UtilizationChart({ data, colorOf, className }: { data: Overview; colorOf: Map<string, string>; className?: string }) {
  const brokers = data.brokers.filter((b) => b.allocated);
  const config: ChartConfig = Object.fromEntries(brokers.map((b) => [b.id, { label: b.alias, color: colorOf.get(b.id) }]));
  const rows = data.timeline.map((p) => ({
    time: p.time,
    ...Object.fromEntries(brokers.map((b) => [b.id, ((p.blocked[b.id] ?? 0) / b.allocated!) * 100])),
  }));
  const names = Object.fromEntries(brokers.map((b) => [b.id, b.alias]));
  return (
    <ChartContainer config={config} className={cn("aspect-auto h-72 w-full", className)}>
      <LineChart data={rows} margin={{ left: 0, right: 12, top: 8 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey="time" tickLine={false} axisLine={false} minTickGap={32} />
        <YAxis tickLine={false} axisLine={false} width={44} tickFormatter={(v: number) => `${v}%`} domain={[0, (max: number) => Math.max(100, Math.ceil(max / 10) * 10)]} />
        <ReferenceLine y={100} stroke="var(--destructive)" strokeDasharray="4 4" />
        <ChartTooltip content={<ChartTip format={(v) => pct(v)} names={names} />} />
        {brokers.map((b) => (
          <Line key={b.id} dataKey={b.id} name={b.alias} type="stepAfter" stroke={colorOf.get(b.id)} strokeWidth={2} dot={false} isAnimationActive={false} />
        ))}
      </LineChart>
    </ChartContainer>
  );
}

function ExecutionsTable({
  rows,
  aliasOf,
  colorOf,
}: {
  rows: Overview["executions"];
  aliasOf: Map<string, string>;
  colorOf: Map<string, string>;
}) {
  if (!rows.length) return <p className="py-8 text-center text-sm text-muted-foreground">No executions today</p>;
  const total = rows.reduce((s, r) => s + r.pnl, 0);
  return (
    <div className="max-h-[480px] overflow-auto">
      <Table>
        <TableHeader className="sticky top-0 bg-card">
          <TableRow>
            <TableHead>Entry</TableHead>
            <TableHead>Exit</TableHead>
            <TableHead>Strategy</TableHead>
            <TableHead>Broker</TableHead>
            <TableHead>Ticker</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Open legs</TableHead>
            <TableHead className="text-right">P&L</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.id}>
              <TableCell className="tabular-nums">{r.entryTime.slice(11, 16)}</TableCell>
              <TableCell className="tabular-nums">{r.exitTime?.slice(11, 16) || "—"}</TableCell>
              <TableCell className="max-w-80 truncate font-mono text-xs" title={r.name}>
                {r.strategy}
              </TableCell>
              <TableCell>
                <span className="flex items-center gap-1.5">
                  <span className="size-2 rounded-full" style={{ background: colorOf.get(r.brokerId) ?? "var(--muted-foreground)" }} />
                  {aliasOf.get(r.brokerId) ?? r.brokerId.slice(-6)}
                </span>
              </TableCell>
              <TableCell>{r.ticker}</TableCell>
              <TableCell>
                <Badge variant="outline" className={STATUS_STYLE[r.status]}>
                  {r.status}
                </Badge>
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {r.openLegs}
                {r.orphanLegs > 0 && <AlertTriangle className="ml-1 inline size-3 text-amber-400" />}
              </TableCell>
              <TableCell className={cn("text-right tabular-nums", pnlClass(r.pnl))}>{inr(r.pnl)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell colSpan={7}>{rows.length} executions</TableCell>
            <TableCell className={cn("text-right tabular-nums", pnlClass(total))}>{inr(total)}</TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}
