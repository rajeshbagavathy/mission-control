"use client";

import { AlertTriangle, ArrowRight, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
import useSWR from "swr";

import { BrokerFilter } from "@/components/broker-filter";
import { ErrorNote, Kpi, PageHeader } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { IndexPayoffStack } from "@/components/views/index-payoff-stack";
import { MarketMapChart } from "@/components/views/market-map";
import { STATUS_STYLE, UtilBar } from "@/components/views/overview-view";
import { thetaView } from "@/components/views/payoff-view";
import { groupAccountsByIndex } from "@/lib/analytics/index-book";
import { istDate } from "@/lib/analytics/time";
import { RiskLine } from "@/components/views/risk-line";
import { AutoActivateStrip } from "@/components/views/auto-activate-strip";
import { SlotsLine } from "@/components/views/slots-line";
import { fetcher } from "@/lib/fetcher";
import { BROKER_COLORS, clock, inr, inrCompact, num, pct, pnlClass } from "@/lib/format";
import type { MarginIncident } from "@/lib/server/services/margin-retry";
import type { LevelGroup, MarketMap } from "@/lib/server/services/market-map";
import type { BrokerSummary, Overview } from "@/lib/server/services/overview";
import type { PayoffResponse } from "@/lib/server/services/payoff";
import type { RiskAlert, RiskReport } from "@/lib/server/services/risk";
import type { SlippageReport } from "@/lib/server/services/slippage";
import { useLiveMtm } from "@/lib/use-live-mtm";
import { cn } from "@/lib/utils";

interface RetryResponse {
  incidents: MarginIncident[];
  autoRetry: boolean;
}

const DECISION_LABEL: Record<MarginIncident["decision"], string> = {
  retry: "retry",
  "blocked-hedge-first": "blocked - hedge first",
  "blocked-open-legs": "blocked - open legs",
  "strategy-exited": "strategy carried on",
  "still-running": "still running",
  "nothing-fits": "nothing fits",
  "sizing-failed": "sizing failed",
};

type Rec = Overview["reconciliation"][number];

const ALL_LEVELS: LevelGroup[] = ["day", "sl", "oi", "be", "em"];

/** "NE_CASR_BIG_V9_2ac09063bc18_dte0_cas20260801_0917" -> "NE_CASR_BIG_V9_2ac09063bc18_dte0_0917"; the full name stays in the tooltip. */
const shortName = (name: string) => name.replace(/_cas\d{8}/, "");

export function SummaryView() {
  const overview = useSWR<Overview>("/api/overview", fetcher, {
    refreshInterval: (d) => (d?.marketOpen ? 10_000 : 120_000),
    keepPreviousData: true,
  });
  const marketOpen = !!overview.data?.marketOpen;
  const [payoffBrokers, setPayoffBrokers] = useState<string[]>([]);
  const indexGroups = useMemo(() => {
    const data = overview.data;
    if (!data) return [];
    return groupAccountsByIndex(
      data.brokers.map((b) => ({ id: b.id, alias: b.alias })),
      data.executions.map((e) => ({ broker: e.brokerId, ticker: e.ticker, name: e.name, creation_ts: e.entryTime })),
      istDate(),
    );
  }, [overview.data]);
  const slippage = useSWR<SlippageReport>("/api/slippage?days=1", fetcher, {
    refreshInterval: marketOpen ? 60_000 : 0,
    keepPreviousData: true,
  });
  const retries = useSWR<RetryResponse>("/api/margin-retry", fetcher, {
    refreshInterval: marketOpen ? 30_000 : 0,
    keepPreviousData: true,
  });
  const risk = useSWR<RiskReport>("/api/risk", fetcher, {
    refreshInterval: marketOpen ? 60_000 : 0,
    keepPreviousData: true,
  });

  const data = overview.data;
  const live = useLiveMtm();
  const brokers = useMemo(() => {
    const liveMtm = new Map(live?.brokers.map((b) => [b.id, b.mtm]));
    return (data?.brokers ?? []).map((b) => ({ ...b, mtm: liveMtm.get(b.id) ?? b.mtm }));
  }, [data?.brokers, live]);
  const colorOf = useMemo(() => new Map(brokers.map((b, i) => [b.id, BROKER_COLORS[i % BROKER_COLORS.length]])), [brokers]);
  const aliasOf = useMemo(() => new Map(brokers.map((b) => [b.id, b.alias])), [brokers]);
  const incidents = useMemo(() => retries.data?.incidents ?? [], [retries.data?.incidents]);

  const totals = useMemo(() => {
    const allocated = brokers.reduce((s, b) => s + (b.allocated ?? 0), 0);
    const used = brokers.reduce((s, b) => s + (b.brokerUsed ?? b.blocked.total), 0);
    const peak = Math.max(used, ...(data?.timeline ?? []).map((p) => Object.values(p.blocked).reduce((s, v) => s + v, 0)));
    const executions = data?.executions ?? [];
    const mismatches = (data?.reconciliation ?? []).reduce((s, r) => s + r.mismatches.filter((m) => m.confirmed).length, 0);
    return {
      allocated,
      used,
      peak,
      pnl: brokers.reduce((s, b) => s + b.mtm, 0),
      realized: brokers.reduce((s, b) => s + b.realized, 0),
      openLegs: brokers.reduce((s, b) => s + b.openLegs, 0),
      orphanLegs: brokers.reduce((s, b) => s + b.orphanLegs, 0),
      strategies: new Set(executions.map((e) => e.strategy)).size,
      running: executions.filter((e) => e.openLegs > 0 || e.status === "Live").length,
      errored: executions.filter((e) => e.status === "Error").length,
      executions: executions.length,
      mismatches,
    };
  }, [brokers, data?.timeline, data?.executions, data?.reconciliation]);

  const slip = slippage.data?.totals;
  const refreshAll = () => {
    void overview.mutate();
    void slippage.mutate();
    void retries.mutate();
    void risk.mutate();
  };
  const loading = overview.isLoading;

  return (
    <>
      <PageHeader
        title="Summary"
        description={data ? `All accounts, today · prices ${data.priceSource} · updated ${clock(data.asOf)}` : "Loading live state…"}
      >
        <Button variant="outline" size="sm" onClick={refreshAll} disabled={overview.isValidating}>
          <RefreshCw className={cn(overview.isValidating && "animate-spin")} />
          Refresh
        </Button>
      </PageHeader>
      <ErrorNote error={overview.error} />
      <AutoActivateStrip refresh={marketOpen} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-7">
        <Kpi
          loading={loading}
          label="P&L today"
          value={inr(totals.pnl)}
          valueClassName={pnlClass(totals.pnl)}
          sub={
            <>
              {`booked ${inr(totals.realized)} · open ${inr(totals.pnl - totals.realized)}`}
              <RiskLine data={risk.data} />
            </>
          }
        />
        <Kpi
          loading={loading}
          label="Margin used"
          value={inrCompact(totals.used)}
          sub={
            <>
              {totals.allocated
                ? `${pct((totals.used / totals.allocated) * 100)} of ${inrCompact(totals.allocated)} · peak ${pct((totals.peak / totals.allocated) * 100)}`
                : null}
              <SlotsLine refresh={marketOpen} />
            </>
          }
        />
        <Kpi
          loading={loading}
          label="Open legs"
          value={totals.openLegs}
          valueClassName={totals.orphanLegs ? "text-amber-400" : undefined}
          sub={totals.orphanLegs ? `${totals.orphanLegs} unmanaged (errored strategy)` : "all managed by AlgoTest"}
        />
        <Kpi
          loading={loading}
          label="Strategies today"
          value={totals.strategies}
          sub={`${totals.executions} executions · ${totals.running} running · ${totals.errored} errored`}
          valueClassName={totals.errored ? "text-amber-400" : undefined}
        />
        <Kpi
          loading={slippage.isLoading}
          label="Order slip"
          value={inr(slip?.totalRupees)}
          valueClassName={pnlClass(-(slip?.totalRupees ?? 0))}
          sub={slip ? `entry ${inr(slip.entryRupees)} · exit ${inr(slip.exitRupees)} · ${slip.fills} fills` : undefined}
        />
        <Kpi
          loading={slippage.isLoading}
          label="Strategy slip"
          value={inr(slip?.strategySlip)}
          valueClassName={pnlClass(-(slip?.strategySlip ?? 0))}
          sub={
            slip
              ? `${slip.strategyExits} OSL/target exits · detection ${inr(slip.detectionOvershoot)}`
              : undefined
          }
        />
        <Kpi
          loading={loading || retries.isLoading}
          label="Alerts"
          value={incidents.length + totals.mismatches}
          valueClassName={incidents.length + totals.mismatches ? "text-amber-400" : "text-emerald-400"}
          sub={`${incidents.length} margin rejection${incidents.length === 1 ? "" : "s"} · ${totals.mismatches} position mismatch${totals.mismatches === 1 ? "" : "es"}`}
        />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        {loading
          ? [0, 1, 2].map((i) => <Skeleton key={i} className="h-36 rounded-xl" />)
          : brokers.map((b) => (
              <AccountCard
                key={b.id}
                broker={b}
                color={colorOf.get(b.id)!}
                rec={data?.reconciliation.find((r) => r.brokerId === b.id)}
                slippage={slippage.data?.byBroker.find((g) => g.key === b.id)}
                incidents={incidents.filter((i) => i.brokerId === b.id)}
              />
            ))}
      </div>

      <div className="mt-4">
        <IndexPayoffStack
          groups={indexGroups}
          renderGroup={(group) => (
            <PayoffCard
              ticker={group.ticker}
              aliases={group.aliases}
              brokerIds={group.brokerIds ?? []}
              marketOpen={marketOpen}
              brokers={payoffBrokers}
              onBrokers={setPayoffBrokers}
            />
          )}
        />
      </div>

      <Attention data={data} incidents={incidents} riskAlerts={risk.data?.alerts ?? []} aliasOf={aliasOf} colorOf={colorOf} />

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <StrategiesCard data={data} brokers={brokers} colorOf={colorOf} loading={loading} className="xl:col-span-2" />
        <SlippageCard data={slippage.data} loading={slippage.isLoading} error={slippage.error} aliasOf={aliasOf} colorOf={colorOf} />
      </div>
    </>
  );
}

function DetailsLink({ href }: { href: string }) {
  return (
    <CardAction>
      <Button variant="ghost" size="sm" asChild>
        <Link href={href}>
          Details <ArrowRight />
        </Link>
      </Button>
    </CardAction>
  );
}

function Empty({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex items-center justify-center text-sm text-muted-foreground", className)}>{children}</div>;
}

function StatusDot({ ok, label, title }: { ok: boolean; label: string; title?: string }) {
  return (
    <span className="inline-flex items-center gap-1" title={title}>
      <span className={cn("size-1.5 rounded-full", ok ? "bg-emerald-500" : "bg-amber-500")} />
      {label}
    </span>
  );
}

function positionsLine(rec: Rec | undefined): ReactNode {
  if (!rec || !rec.enabled) return "positions not compared";
  if (rec.error) return <span className="text-amber-400">positions check failed</span>;
  const confirmed = rec.mismatches.filter((m) => m.confirmed).length;
  if (confirmed) return <span className="text-rose-400">{confirmed} position mismatch{confirmed > 1 ? "es" : ""}</span>;
  return <span className="text-emerald-400">positions in sync</span>;
}

function AccountCard({
  broker: b,
  color,
  rec,
  slippage,
  incidents,
}: {
  broker: BrokerSummary;
  color: string;
  rec: Rec | undefined;
  slippage: SlippageReport["byBroker"][number] | undefined;
  incidents: MarginIncident[];
}) {
  const retried = incidents.filter((i) => i.autoRetry?.ok).length;
  const used = b.brokerUsed ?? b.blocked.total;
  return (
    <Card size="sm">
      <CardContent className="flex flex-col gap-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-medium">
              <span className="size-2.5 shrink-0 rounded-full" style={{ background: color }} />
              <span className="truncate">{b.alias}</span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              {b.ticker && <span className="font-medium text-foreground">{b.ticker}</span>}
              {b.mixedIndex && <span className="text-amber-400">mixed indexes</span>}
              <span>{b.brokerType}</span>
              <StatusDot ok={b.brokerLoggedIn} label="AlgoTest" />
              <StatusDot ok={b.brokerApi.ok} label="API" title={b.brokerApi.error ?? undefined} />
            </div>
          </div>
          <div className="text-right">
            <div className={cn("text-2xl font-semibold tabular-nums", pnlClass(b.mtm))}>{inr(b.mtm)}</div>
            <div className="text-xs text-muted-foreground tabular-nums">booked {inr(b.realized)}</div>
          </div>
        </div>
        <div>
          <div className="mb-1 flex justify-between text-xs tabular-nums">
            <span>
              <span className="font-medium">{pct(b.utilizationPct)}</span>
              <span className="text-muted-foreground"> used · peak {pct(b.peakUtilizationPct)}</span>
            </span>
            <span className="text-muted-foreground">
              {inrCompact(used)} of {inrCompact(b.allocated)} · <span className="text-foreground">{inrCompact(b.available)} free</span>
            </span>
          </div>
          <UtilBar now={b.utilizationPct} peak={b.peakUtilizationPct} color={color} />
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <span>
            <span className="text-foreground">{b.openLegs}</span> open legs
            {b.orphanLegs > 0 && <span className="text-amber-400"> ({b.orphanLegs} unmanaged)</span>}
          </span>
          <span>
            <span className="text-foreground">{b.executionsToday}</span> execs
            {b.errorsToday > 0 && <span className="text-amber-400"> ({b.errorsToday} errored)</span>}
          </span>
          <span>
            order{" "}
            <span className={pnlClass(-(slippage?.totalRupees ?? 0))}>{slippage ? inr(slippage.totalRupees) : "—"}</span>
            {" · strat "}
            <span className={pnlClass(-(slippage?.strategySlip ?? 0))}>
              {slippage?.strategyExits ? inr(slippage.strategySlip) : "—"}
            </span>
          </span>
          <span className={incidents.length ? "text-amber-400" : undefined}>
            {incidents.length} rejected{incidents.length > 0 && ` · ${retried} retried`}
          </span>
          <span>{positionsLine(rec)}</span>
        </div>
      </CardContent>
    </Card>
  );
}

function PayoffCard({
  ticker,
  aliases,
  brokerIds,
  marketOpen,
  brokers,
  onBrokers,
}: {
  ticker: string;
  aliases: string[];
  brokerIds: string[];
  marketOpen: boolean;
  brokers: string[];
  onBrokers: (ids: string[]) => void;
}) {
  const scoped = brokers.length ? brokerIds.filter((id) => brokers.includes(id)) : brokerIds;
  const payoffParams = new URLSearchParams({ range: "2", ticker });
  if (scoped.length) payoffParams.set("brokers", scoped.join(","));
  const payoff = useSWR<PayoffResponse>(scoped.length ? `/api/payoff?${payoffParams}` : null, fetcher, {
    refreshInterval: marketOpen ? 10_000 : 0,
    keepPreviousData: true,
  });
  const data = payoff.data;
  const p = data?.payoff;
  const mapParams = new URLSearchParams({ ticker });
  if (scoped.length) mapParams.set("brokers", scoped.join(","));
  if (p) mapParams.set("expiry", String(p.targetExpiryMs));
  const map = useSWR<MarketMap>(p ? `/api/payoff/market?${mapParams}` : null, fetcher, {
    refreshInterval: marketOpen ? 15_000 : 0,
    keepPreviousData: true,
  });
  const theta = thetaView(data);
  const openMtm = (data?.legs ?? []).reduce((s, l) => s + l.mtm, 0);
  const loading = payoff.isLoading;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          Payoff · {ticker}
          <span className="ml-2 text-sm font-normal text-muted-foreground">{aliases.join(", ")}</span>
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-2">
          <span>
            Today&apos;s candles, payoff and open interest on one price axis, ±2% of spot · {data?.legs.length ?? 0} legs
          </span>
          <BrokerFilter brokers={data?.brokers.filter((b) => brokerIds.includes(b.id)) ?? []} value={brokers} onChange={onBrokers} />
        </CardDescription>
        <DetailsLink href="/payoff" />
      </CardHeader>
      <CardContent className="flex flex-col gap-4 md:flex-row">
        <div className="grid shrink-0 grid-cols-2 content-start gap-x-4 gap-y-2 md:w-56 md:grid-cols-1">
          <Stat label="Spot" value={num(data?.spot)} />
          <Stat
            label="P&L (T+0)"
            value={inr(p ? p.pnlNow : data?.realized)}
            className={pnlClass(p ? p.pnlNow : data?.realized)}
            sub={`open ${inr(openMtm)}`}
          />
          <Stat label="Max profit / loss" value={`${inrCompact(p?.maxProfit)} / ${inrCompact(p?.maxLoss)}`} sub="at expiry, in range" />
          <Stat
            label="Breakevens"
            value={p?.breakevens.length ? p.breakevens.map((b) => Math.round(b)).join(" · ") : "—"}
          />
          <Stat label="Delta" value={inr(p?.greeks.delta)} sub="₹ per point" className={pnlClass(p?.greeks.delta)} />
          <Stat label={theta.label} value={inrCompact(theta.value)} sub={theta.sub} className={pnlClass(theta.value)} />
        </div>
        <div className="min-w-0 flex-1">
          {p && data?.spot ? (
            <MarketMapChart payoff={data} map={map.data} groups={ALL_LEVELS} oiMode="oi" height={480} />
          ) : loading ? (
            <Skeleton className="h-[480px] w-full" />
          ) : (
            <Empty className="h-72">No open positions right now</Empty>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function Stat({ label, value, sub, className }: { label: string; value: ReactNode; sub?: string; className?: string }) {
  return (
    <div className="flex flex-col">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className={cn("font-semibold tabular-nums", className)}>{value}</span>
      {sub && <span className="text-xs text-muted-foreground">{sub}</span>}
    </div>
  );
}

interface AttentionItem {
  key: string;
  time: string;
  brokerId: string;
  kind: string;
  kindClass: string;
  resolved?: string;
  what: string;
  detail: string;
  href: string;
}

function Attention({
  data,
  incidents,
  riskAlerts,
  aliasOf,
  colorOf,
}: {
  data: Overview | undefined;
  incidents: MarginIncident[];
  riskAlerts: RiskAlert[];
  aliasOf: Map<string, string>;
  colorOf: Map<string, string>;
}) {
  const items: AttentionItem[] = [];
  for (const a of riskAlerts) {
    items.push({
      key: `r|${a.key}`,
      time: "now",
      brokerId: a.brokerId ?? "",
      kind: "risk",
      kindClass: a.tone === "bad" ? "border-rose-500/50 text-rose-400" : "border-amber-500/40 text-amber-400",
      what: a.ticker ?? a.title,
      detail: a.detail,
      href: "/risk",
    });
  }
  for (const i of incidents) {
    const auto = i.autoRetry;
    const retriedLots = auto?.ok ? auto.lots : i.manualRetry?.multiplier;
    const retried = !!retriedLots && i.manualRetry?.status !== "Error" && !i.openNakedLegs;
    items.push({
      key: `m|${i.executionId}`,
      time: i.rejectedAt.slice(0, 5),
      brokerId: i.brokerId,
      kind: "margin rejection",
      kindClass: i.openNakedLegs ? "border-rose-500/50 text-rose-400" : "border-amber-500/40 text-amber-400",
      resolved: retried ? `retried at ${retriedLots} lot${retriedLots > 1 ? "s" : ""}` : undefined,
      what: `${shortName(i.name)} · x${i.multiplier}`,
      detail: auto
        ? auto.ok
          ? `Auto-retried at ${auto.lots} lot${auto.lots > 1 ? "s" : ""}.`
          : `Auto-retry: ${auto.error}`
        : i.manualRetry
          ? `Re-run at ${i.manualRetry.createdAt} (${i.manualRetry.status}).`
          : `${DECISION_LABEL[i.decision]}: ${i.reason}`,
      href: "/retries",
    });
  }
  for (const r of data?.reconciliation ?? []) {
    for (const m of r.mismatches.filter((x) => x.confirmed)) {
      items.push({
        key: `p|${r.brokerId}|${m.key}`,
        time: clock(m.firstSeen).slice(0, 5),
        brokerId: r.brokerId,
        kind: "position mismatch",
        kindClass: "border-rose-500/50 text-rose-400",
        what: m.symbol,
        detail: `AlgoTest ${m.algotestQty}, broker ${m.brokerQty}`,
        href: "/positions",
      });
    }
    if (r.enabled && r.error) {
      items.push({
        key: `pe|${r.brokerId}`,
        time: "",
        brokerId: r.brokerId,
        kind: "positions check failed",
        kindClass: "border-amber-500/40 text-amber-400",
        what: "Broker positions",
        detail: r.error,
        href: "/positions",
      });
    }
  }
  for (const e of data?.executions ?? []) {
    if (e.status !== "Error" && !e.orphanLegs) continue;
    items.push({
      key: `e|${e.id}`,
      time: e.entryTime.slice(11, 16),
      brokerId: e.brokerId,
      kind: e.orphanLegs ? "unmanaged legs" : "strategy error",
      kindClass: e.orphanLegs ? "border-rose-500/50 text-rose-400" : "border-amber-500/40 text-amber-400",
      what: shortName(e.name),
      detail: e.orphanLegs ? `${e.orphanLegs} leg(s) still open after AlgoTest stopped managing it` : "AlgoTest marked the strategy as errored",
      href: "/capital",
    });
  }
  if (!items.length) return null;
  items.sort((a, b) => b.time.localeCompare(a.time));

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <AlertTriangle className="size-4 text-amber-400" />
          Needs attention
          <Badge variant="outline">{items.length}</Badge>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="max-h-72 overflow-auto">
          <Table>
            <TableBody>
              {items.map((it) => (
                <TableRow key={it.key}>
                  <TableCell className="w-14 tabular-nums text-muted-foreground">{it.time}</TableCell>
                  <TableCell className="w-44">
                    {it.brokerId ? (
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-full" style={{ background: colorOf.get(it.brokerId) }} />
                        {aliasOf.get(it.brokerId) ?? it.brokerId.slice(-6)}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">All accounts</span>
                    )}
                  </TableCell>
                  <TableCell className="w-64">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className={it.kindClass}>
                        {it.kind}
                      </Badge>
                      {it.resolved && (
                        <Badge variant="outline" className="border-emerald-500/50 text-emerald-400" title="Retry went through at a smaller size; no action needed">
                          {it.resolved}
                        </Badge>
                      )}
                    </span>
                  </TableCell>
                  <TableCell className="max-w-96 truncate font-mono text-xs" title={it.what}>
                    {it.what}
                  </TableCell>
                  <TableCell className="whitespace-normal text-sm">{it.detail}</TableCell>
                  <TableCell className="w-10 text-right">
                    <Link href={it.href} className="text-muted-foreground hover:text-foreground" aria-label="Open details">
                      <ArrowRight className="size-4" />
                    </Link>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}

interface StrategyRow {
  strategy: string;
  ticker: string;
  entry: string;
  exit: string;
  cells: Map<string, { pnl: number; runs: number; status: string; openLegs: number }>;
  total: number;
}

function StrategiesCard({
  data,
  brokers,
  colorOf,
  loading,
  className,
}: {
  data: Overview | undefined;
  brokers: BrokerSummary[];
  colorOf: Map<string, string>;
  loading: boolean;
  className?: string;
}) {
  const rows = useMemo(() => {
    const byKey = new Map<string, StrategyRow>();
    for (const e of data?.executions ?? []) {
      const row = byKey.get(e.strategy) ?? {
        strategy: e.strategy,
        ticker: e.ticker,
        entry: e.entryTime.slice(11, 16),
        exit: e.exitTime?.slice(11, 16) ?? "",
        cells: new Map(),
        total: 0,
      };
      const cell = row.cells.get(e.brokerId) ?? { pnl: 0, runs: 0, status: e.status, openLegs: 0 };
      cell.pnl += e.pnl;
      cell.runs += 1;
      cell.openLegs += e.openLegs;
      // Executions arrive sorted by entry time, so the last run's status wins.
      cell.status = e.status;
      row.cells.set(e.brokerId, cell);
      row.total += e.pnl;
      if (e.entryTime.slice(11, 16) < row.entry) row.entry = e.entryTime.slice(11, 16);
      byKey.set(e.strategy, row);
    }
    return [...byKey.values()].sort((a, b) => a.entry.localeCompare(b.entry) || a.strategy.localeCompare(b.strategy));
  }, [data?.executions]);
  const accountTotals = brokers.map((b) => rows.reduce((s, r) => s + (r.cells.get(b.id)?.pnl ?? 0), 0));
  const grand = rows.reduce((s, r) => s + r.total, 0);

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>Today&apos;s strategies</CardTitle>
        <CardDescription>
          P&L per account including open legs marked to market · ×n = executions (re-runs and retries)
        </CardDescription>
        <DetailsLink href="/capital" />
      </CardHeader>
      <CardContent>
        {loading ? (
          <Skeleton className="h-64 w-full" />
        ) : !rows.length ? (
          <Empty className="h-32">No executions today</Empty>
        ) : (
          <div className="max-h-[520px] overflow-auto">
            <Table>
              <TableHeader className="sticky top-0 z-10 bg-card">
                <TableRow>
                  <TableHead>Entry</TableHead>
                  <TableHead>Exit</TableHead>
                  <TableHead>Index</TableHead>
                  <TableHead>Strategy</TableHead>
                  {brokers.map((b) => (
                    <TableHead key={b.id} className="text-right">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="size-2 rounded-full" style={{ background: colorOf.get(b.id) }} />
                        {b.alias}
                      </span>
                    </TableHead>
                  ))}
                  <TableHead className="text-right">Total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.strategy}>
                    <TableCell className="tabular-nums">{r.entry}</TableCell>
                    <TableCell className="tabular-nums text-muted-foreground">{r.exit || "—"}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{r.ticker}</TableCell>
                    <TableCell className="max-w-80 truncate font-mono text-xs" title={r.strategy}>
                      {shortName(r.strategy)}
                    </TableCell>
                    {brokers.map((b) => {
                      const c = r.cells.get(b.id);
                      if (!c) {
                        return (
                          <TableCell key={b.id} className="text-right text-muted-foreground">
                            —
                          </TableCell>
                        );
                      }
                      return (
                        <TableCell key={b.id} className="text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <Badge variant="outline" className={cn("px-1.5 py-0 text-[10px]", STATUS_STYLE[c.status])}>
                              {c.status}
                              {c.runs > 1 && ` ×${c.runs}`}
                            </Badge>
                            <span className={cn("w-20 tabular-nums", pnlClass(c.pnl))}>{inr(c.pnl)}</span>
                          </div>
                        </TableCell>
                      );
                    })}
                    <TableCell className={cn("text-right tabular-nums", pnlClass(r.total))}>{inr(r.total)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
              <TableFooter>
                <TableRow>
                  <TableCell colSpan={3}>{rows.length} strategies</TableCell>
                  {accountTotals.map((t, i) => (
                    <TableCell key={brokers[i].id} className={cn("text-right tabular-nums", pnlClass(t))}>
                      {inr(t)}
                    </TableCell>
                  ))}
                  <TableCell className={cn("text-right tabular-nums", pnlClass(grand))}>{inr(grand)}</TableCell>
                </TableRow>
              </TableFooter>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function SlippageCard({
  data,
  loading,
  error,
  aliasOf,
  colorOf,
}: {
  data: SlippageReport | undefined;
  loading: boolean;
  error: unknown;
  aliasOf: Map<string, string>;
  colorOf: Map<string, string>;
}) {
  const worst = (data?.worstFills ?? []).filter((f) => f.rupees > 0).slice(0, 4);
  const worstStrat = (data?.strategyExits ?? []).slice(0, 4);
  const hasOrder = (data?.byBroker.length ?? 0) > 0;
  const hasStrat = (data?.totals.strategyExits ?? 0) > 0;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Today&apos;s slippage</CardTitle>
        <CardDescription>
          Order {data ? inr(data.totals.totalRupees) : "—"} · Strategy {hasStrat ? inr(data!.totals.strategySlip) : "—"}
          {hasStrat ? ` (${data!.totals.strategyExits} exits)` : ""}
        </CardDescription>
        <DetailsLink href="/slippage" />
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ErrorNote error={error} />
        {loading ? (
          <Skeleton className="h-48 w-full" />
        ) : !hasOrder && !hasStrat ? (
          <Empty className="h-32">No fills or OSL exits today</Empty>
        ) : (
          <>
            {hasOrder ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Account</TableHead>
                    <TableHead className="text-right">Order</TableHead>
                    <TableHead className="text-right">Strategy</TableHead>
                    <TableHead className="text-right">Avg pts</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data!.byBroker.map((g) => (
                    <TableRow key={g.key}>
                      <TableCell>
                        <span className="flex items-center gap-1.5">
                          <span className="size-2 rounded-full" style={{ background: colorOf.get(g.key) }} />
                          {aliasOf.get(g.key) ?? g.key.slice(-6)}
                        </span>
                      </TableCell>
                      <TableCell className={cn("text-right tabular-nums", pnlClass(-g.totalRupees))}>{inr(g.totalRupees)}</TableCell>
                      <TableCell className={cn("text-right tabular-nums", pnlClass(-g.strategySlip))}>
                        {g.strategyExits ? inr(g.strategySlip) : "—"}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{num(g.avgPoints)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : null}
            {worstStrat.length > 0 && (
              <div>
                <p className="mb-1 text-xs font-medium text-muted-foreground">Worst strategy slip (OSL/target)</p>
                <Table>
                  <TableBody>
                    {worstStrat.map((x) => (
                      <TableRow key={x.executionId}>
                        <TableCell>
                          <span className="size-2 rounded-full inline-block" style={{ background: colorOf.get(x.brokerId) }} />
                        </TableCell>
                        <TableCell className="max-w-36 truncate font-mono text-xs" title={x.strategy}>
                          {x.strategy.replace(/^NE_MONTHLY_V1_/, "").slice(0, 28)}
                        </TableCell>
                        <TableCell className="text-right text-xs tabular-nums text-muted-foreground">
                          {inr(x.limitPnl)} → {inr(x.actualPnl)}
                        </TableCell>
                        <TableCell className={cn("text-right tabular-nums", pnlClass(-x.strategySlip))}>{inr(x.strategySlip)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {worst.length > 0 && (
              <div>
                <p className="mb-1 text-xs font-medium text-muted-foreground">Worst order fills</p>
                <Table>
                  <TableBody>
                    {worst.map((f) => (
                      <TableRow key={`${f.legId}|${f.phase}`}>
                        <TableCell>
                          <span className="size-2 rounded-full inline-block" style={{ background: colorOf.get(f.brokerId) }} />
                        </TableCell>
                        <TableCell className="font-mono text-xs">{f.symbol}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {f.phase} {f.side.toLowerCase()}
                        </TableCell>
                        <TableCell className="text-right text-xs tabular-nums text-muted-foreground">
                          {num(f.trigger)} → {num(f.fill)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-rose-400">{inr(f.rupees)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
