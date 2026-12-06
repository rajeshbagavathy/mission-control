"use client";

import { ArrowDownWideNarrow, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { toast } from "sonner";
import useSWR from "swr";

import { BrokerFilter } from "@/components/broker-filter";
import { ChartTip } from "@/components/chart-tip";
import { ErrorNote, Kpi, PageHeader } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fetcher } from "@/lib/fetcher";
import { BROKER_COLORS, inr, inrCompact, num, pct, pnlClass } from "@/lib/format";
import type { SlippageReport } from "@/lib/server/services/slippage";
import { cn } from "@/lib/utils";

const istToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
function shift(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const PRESETS = [
  { id: "1", label: "Today", days: 1 },
  { id: "7", label: "7D", days: 7 },
  { id: "30", label: "30D", days: 30 },
  { id: "90", label: "90D", days: 90 },
  { id: "365", label: "1Y", days: 365 },
];

type StrategySort = "totalRupees" | "avgPct" | "fills" | "slippagePctOfPnl" | "strategySlip";

export function SlippageView() {
  const [to, setTo] = useState(istToday);
  const [from, setFrom] = useState(() => shift(istToday(), -29));
  const [brokers, setBrokers] = useState<string[]>([]);
  const [ticker, setTicker] = useState("all");
  const [syncing, setSyncing] = useState(false);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<StrategySort>("totalRupees");

  const params = new URLSearchParams({ from, to });
  if (brokers.length) params.set("brokers", brokers.join(","));
  if (ticker !== "all") params.set("ticker", ticker);
  const key = `/api/slippage?${params}`;
  const { data, error, isLoading, isValidating, mutate } = useSWR<SlippageReport>(key, fetcher, { keepPreviousData: true });

  const preset = PRESETS.find((p) => to === istToday() && from === shift(to, -(p.days - 1)))?.id ?? "";
  const aliasOf = useMemo(() => new Map((data?.brokers ?? []).map((b) => [b.id, b.alias])), [data?.brokers]);
  const colorOf = useMemo(
    () => new Map((data?.brokers ?? []).map((b, i) => [b.id, BROKER_COLORS[i % BROKER_COLORS.length]])),
    [data?.brokers],
  );

  async function resync() {
    setSyncing(true);
    try {
      await mutate(fetcher<SlippageReport>(`${key}&force=1`), { revalidate: false });
      toast.success("History resynced from AlgoTest");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }

  const t = data?.totals;
  const ideal = t ? t.realizedPnl + t.totalRupees : null;

  return (
    <>
      <PageHeader
        title="Slippage"
        description="Order slip = fill vs AlgoTest trigger price. Strategy slip = final P&L vs the Overall SL/Target that fired. Positive = cost."
      >
        <Button variant="outline" size="sm" onClick={resync} disabled={syncing}>
          <RefreshCw className={cn((syncing || isValidating) && "animate-spin")} />
          Resync history
        </Button>
      </PageHeader>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          value={preset}
          onValueChange={(id) => {
            const p = PRESETS.find((x) => x.id === id);
            if (!p) return;
            const today = istToday();
            setTo(today);
            setFrom(shift(today, -(p.days - 1)));
          }}
        >
          {PRESETS.map((p) => (
            <ToggleGroupItem key={p.id} value={p.id} className="px-3">
              {p.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="flex items-center gap-1.5">
          <Input type="date" className="h-8 w-36" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} />
          <span className="text-muted-foreground">→</span>
          <Input type="date" className="h-8 w-36" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} />
        </div>
        <Select value={ticker} onValueChange={setTicker}>
          <SelectTrigger size="sm" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All underlyings</SelectItem>
            {(data?.tickers ?? []).map((x) => (
              <SelectItem key={x} value={x}>
                {x}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <BrokerFilter brokers={data?.brokers ?? []} value={brokers} onChange={setBrokers} />
      </div>
      <ErrorNote error={error} />
      {t?.strategyExitsPending ? (
        <p className="mb-3 text-sm text-amber-400">
          Strategy-slippage notifications still syncing for {t.strategyExitsPending} older exits — refresh to continue (cached after first pull).
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-8">
        <Kpi loading={isLoading} label="Order slippage" value={inr(t?.totalRupees)} valueClassName={pnlClass(-(t?.totalRupees ?? 0))} sub={`${t?.fills ?? 0} fills · ${t?.executions ?? 0} executions`} />
        <Kpi loading={isLoading} label="On entries" value={inr(t?.entryRupees)} sub={t?.totalRupees ? `${pct((t.entryRupees / t.totalRupees) * 100, 0)} of order` : undefined} />
        <Kpi loading={isLoading} label="On exits" value={inr(t?.exitRupees)} sub={t?.totalRupees ? `${pct((t.exitRupees / t.totalRupees) * 100, 0)} of order` : undefined} />
        <Kpi loading={isLoading} label="Avg per fill" value={`${num(t?.avgPoints)} pts`} sub={t?.fills ? `${inr(t.totalRupees / t.fills)} per fill` : undefined} />
        <Kpi loading={isLoading} label="Realized P&L" value={inr(t?.realizedPnl)} valueClassName={pnlClass(t?.realizedPnl)} sub={`ideal (at trigger) ${inr(ideal)}`} />
        <Kpi
          loading={isLoading}
          label="Order vs ideal P&L"
          value={t?.pctOfIdealPnl != null ? pct(t.pctOfIdealPnl, 0) : "—"}
          valueClassName={t?.pctOfIdealPnl && t.pctOfIdealPnl > 25 ? "text-amber-400" : undefined}
          sub="share of trigger-price P&L lost to fills"
        />
        <Kpi
          loading={isLoading}
          label="Strategy slippage"
          value={inr(t?.strategySlip)}
          valueClassName={pnlClass(-(t?.strategySlip ?? 0))}
          sub={`${t?.strategyExits ?? 0} OSL/target exits · limit − actual`}
        />
        <Kpi
          loading={isLoading}
          label="Detection overshoot"
          value={inr(t?.detectionOvershoot)}
          valueClassName={pnlClass(-(t?.detectionOvershoot ?? 0))}
          sub="limit − MTM when AlgoTest fired square-off"
        />
      </div>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle>Daily slippage by broker</CardTitle>
          <CardDescription>
            {data ? `${data.from} → ${data.to} · history synced ${new Date(data.coverage.syncedAt).toLocaleString("en-IN")}` : "…"}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data?.byDay.length ? (
            <DailyChart data={data} colorOf={colorOf} />
          ) : isLoading ? (
            <Skeleton className="h-72 w-full" />
          ) : (
            <p className="flex h-72 items-center justify-center text-sm text-muted-foreground">No fills in this range</p>
          )}
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle>By broker</CardTitle>
          <CardDescription>Same strategies run on every account, so differences here are mostly broker execution quality</CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Broker</TableHead>
                <TableHead className="text-right">Executions</TableHead>
                <TableHead className="text-right">Fills</TableHead>
                <TableHead className="text-right">Entry</TableHead>
                <TableHead className="text-right">Exit</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Avg pts</TableHead>
                <TableHead className="text-right">Avg % prem.</TableHead>
                <TableHead className="text-right">Realized P&L</TableHead>
                <TableHead className="text-right">Of ideal P&L</TableHead>
                <TableHead className="text-right">Strategy slip</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.byBroker ?? []).map((g) => (
                <TableRow key={g.key}>
                  <TableCell>
                    <span className="flex items-center gap-1.5">
                      <span className="size-2 rounded-full" style={{ background: colorOf.get(g.key) }} />
                      {aliasOf.get(g.key) ?? g.key}
                    </span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{g.executions}</TableCell>
                  <TableCell className="text-right tabular-nums">{g.fills}</TableCell>
                  <TableCell className="text-right tabular-nums">{inr(g.entryRupees)}</TableCell>
                  <TableCell className="text-right tabular-nums">{inr(g.exitRupees)}</TableCell>
                  <TableCell className={cn("text-right font-medium tabular-nums", pnlClass(-g.totalRupees))}>{inr(g.totalRupees)}</TableCell>
                  <TableCell className="text-right tabular-nums">{num(g.avgPoints)}</TableCell>
                  <TableCell className="text-right tabular-nums">{pct(g.avgPct, 2)}</TableCell>
                  <TableCell className={cn("text-right tabular-nums", pnlClass(g.grossPnl))}>{inr(g.grossPnl)}</TableCell>
                  <TableCell className="text-right tabular-nums">{g.slippagePctOfPnl != null ? pct(g.slippagePctOfPnl, 0) : "—"}</TableCell>
                  <TableCell className={cn("text-right tabular-nums", pnlClass(-g.strategySlip))}>
                    {g.strategyExits ? inr(g.strategySlip) : "—"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <StrategyTable data={data} aliasOf={aliasOf} colorOf={colorOf} query={query} setQuery={setQuery} sort={sort} setSort={setSort} />
      <StrategyExitsTable data={data} aliasOf={aliasOf} />
      <WorstFills data={data} aliasOf={aliasOf} />
    </>
  );
}

function DailyChart({ data, colorOf }: { data: SlippageReport; colorOf: Map<string, string> }) {
  const ids = data.brokers.map((b) => b.id).filter((id) => data.byDay.some((d) => typeof d[id] === "number"));
  const config: ChartConfig = Object.fromEntries(ids.map((id) => [id, { label: data.brokers.find((b) => b.id === id)?.alias, color: colorOf.get(id) }]));
  const names = Object.fromEntries(data.brokers.map((b) => [b.id, b.alias]));
  return (
    <ChartContainer config={config} className="aspect-auto h-72 w-full">
      <BarChart data={data.byDay} margin={{ left: 8, right: 8, top: 8 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey="date" tickLine={false} axisLine={false} minTickGap={24} tickFormatter={(d: string) => d.slice(5)} />
        <YAxis tickLine={false} axisLine={false} width={56} tickFormatter={(v: number) => inrCompact(v)} />
        <ChartTooltip
          cursor={{ fill: "var(--muted)", opacity: 0.4 }}
          content={
            <ChartTip
              format={(v) => inr(v)}
              names={names}
              footer={(items) => (
                <div className="mt-1 flex justify-between border-t pt-1 font-medium">
                  <span>Total</span>
                  <span className="font-mono tabular-nums">{inr(items.reduce((s, i) => s + (typeof i.value === "number" ? i.value : 0), 0))}</span>
                </div>
              )}
            />
          }
        />
        {ids.map((id) => (
          <Bar key={id} dataKey={id} name={names[id]} stackId="s" fill={colorOf.get(id)} isAnimationActive={false} />
        ))}
      </BarChart>
    </ChartContainer>
  );
}

function SortHead({ id, label, sort, setSort }: { id: StrategySort; label: string; sort: StrategySort; setSort: (s: StrategySort) => void }) {
  return (
    <TableHead className="text-right">
      <button className={cn("inline-flex items-center gap-1", sort === id && "text-foreground")} onClick={() => setSort(id)}>
        {label}
        {sort === id && <ArrowDownWideNarrow className="size-3" />}
      </button>
    </TableHead>
  );
}

function StrategyTable({
  data,
  aliasOf,
  colorOf,
  query,
  setQuery,
  sort,
  setSort,
}: {
  data: SlippageReport | undefined;
  aliasOf: Map<string, string>;
  colorOf: Map<string, string>;
  query: string;
  setQuery: (q: string) => void;
  sort: StrategySort;
  setSort: (s: StrategySort) => void;
}) {
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.byStrategy ?? [])
      .filter((g) => !q || g.key.toLowerCase().includes(q) || g.ticker.toLowerCase().includes(q))
      .sort((a, b) => (b[sort] ?? -Infinity) - (a[sort] ?? -Infinity));
  }, [data?.byStrategy, query, sort]);

  const head = (id: StrategySort, label: string) => <SortHead id={id} label={label} sort={sort} setSort={setSort} />;

  return (
    <Card className="mt-4">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <div>
          <CardTitle>By strategy</CardTitle>
          <CardDescription>Redeploys (“ (2)”, “ (3)”…) are merged into one strategy · {rows.length} strategies</CardDescription>
        </div>
        <Input placeholder="Filter strategies…" className="h-8 w-60" value={query} onChange={(e) => setQuery(e.target.value)} />
      </CardHeader>
      <CardContent>
        <div className="max-h-[560px] overflow-auto">
          <Table>
            <TableHeader className="sticky top-0 bg-card">
              <TableRow>
                <TableHead>Strategy</TableHead>
                <TableHead>Ticker</TableHead>
                <TableHead>Brokers</TableHead>
                <TableHead className="text-right">Runs</TableHead>
                {head("fills", "Fills")}
                <TableHead className="text-right">Entry</TableHead>
                <TableHead className="text-right">Exit</TableHead>
                {head("totalRupees", "Order slip")}
                {head("avgPct", "Avg % prem.")}
                <TableHead className="text-right">Realized P&L</TableHead>
                {head("slippagePctOfPnl", "Of ideal P&L")}
                {head("strategySlip", "Strategy slip")}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.slice(0, 200).map((g) => (
                <TableRow key={g.key}>
                  <TableCell className="max-w-80 truncate font-mono text-xs" title={g.key}>
                    {g.key}
                  </TableCell>
                  <TableCell>{g.ticker}</TableCell>
                  <TableCell>
                    <span className="flex gap-1">
                      {g.brokers.map((id) => (
                        <span key={id} title={aliasOf.get(id)} className="size-2 rounded-full" style={{ background: colorOf.get(id) }} />
                      ))}
                    </span>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{g.executions}</TableCell>
                  <TableCell className="text-right tabular-nums">{g.fills}</TableCell>
                  <TableCell className="text-right tabular-nums">{inr(g.entryRupees)}</TableCell>
                  <TableCell className="text-right tabular-nums">{inr(g.exitRupees)}</TableCell>
                  <TableCell className={cn("text-right font-medium tabular-nums", pnlClass(-g.totalRupees))}>{inr(g.totalRupees)}</TableCell>
                  <TableCell className="text-right tabular-nums">{pct(g.avgPct, 2)}</TableCell>
                  <TableCell className={cn("text-right tabular-nums", pnlClass(g.grossPnl))}>{inr(g.grossPnl)}</TableCell>
                  <TableCell className="text-right tabular-nums">{g.slippagePctOfPnl != null ? pct(g.slippagePctOfPnl, 0) : "—"}</TableCell>
                  <TableCell className={cn("text-right tabular-nums", pnlClass(-g.strategySlip))}>
                    {g.strategyExits ? inr(g.strategySlip) : "—"}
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

function StrategyExitsTable({ data, aliasOf }: { data: SlippageReport | undefined; aliasOf: Map<string, string> }) {
  const rows = data?.strategyExits ?? [];
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle>Strategy slippage (OSL / target exits)</CardTitle>
        <CardDescription>
          When AlgoTest squares off on Overall SL/Target: strategy slip = limit − actual P&amp;L. Detection overshoot = limit − MTM at fire.
          Order slip on this page is still fill vs trigger price only.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="max-h-[560px] overflow-auto">
          <Table>
            <TableHeader className="sticky top-0 bg-card">
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Broker</TableHead>
                <TableHead>Strategy</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead className="text-right">Limit</TableHead>
                <TableHead className="text-right">MTM at fire</TableHead>
                <TableHead className="text-right">Actual P&amp;L</TableHead>
                <TableHead className="text-right">Strategy slip</TableHead>
                <TableHead className="text-right">Detection</TableHead>
                <TableHead className="text-right">Exit vs mark</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={10} className="text-center text-sm text-muted-foreground">
                    No Overall SL/Target square-offs in this range (first load fetches AlgoTest notifications and caches them)
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((x) => (
                  <TableRow key={x.executionId}>
                    <TableCell className="whitespace-nowrap tabular-nums text-xs">{(x.at || "").slice(0, 19)}</TableCell>
                    <TableCell>{aliasOf.get(x.brokerId) ?? x.brokerId.slice(-6)}</TableCell>
                    <TableCell className="max-w-72 truncate font-mono text-xs" title={x.strategy}>
                      {x.strategy}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">{x.reason}</TableCell>
                    <TableCell className={cn("text-right tabular-nums", pnlClass(x.limitPnl))}>{inr(x.limitPnl)}</TableCell>
                    <TableCell className={cn("text-right tabular-nums", pnlClass(x.triggerPnl))}>{inr(x.triggerPnl)}</TableCell>
                    <TableCell className={cn("text-right tabular-nums", pnlClass(x.actualPnl))}>{inr(x.actualPnl)}</TableCell>
                    <TableCell className={cn("text-right font-medium tabular-nums", pnlClass(-x.strategySlip))}>{inr(x.strategySlip)}</TableCell>
                    <TableCell className={cn("text-right tabular-nums", pnlClass(-x.detectionOvershoot))}>{inr(x.detectionOvershoot)}</TableCell>
                    <TableCell className={cn("text-right tabular-nums", pnlClass(-x.exitVsMark))}>{inr(x.exitVsMark)}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}

function WorstFills({ data, aliasOf }: { data: SlippageReport | undefined; aliasOf: Map<string, string> }) {
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle>Worst fills</CardTitle>
        <CardDescription>Largest single-order slippage in rupees. Latency = trigger to broker fill.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="max-h-[480px] overflow-auto">
          <Table>
            <TableHeader className="sticky top-0 bg-card">
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Broker</TableHead>
                <TableHead>Strategy</TableHead>
                <TableHead>Symbol</TableHead>
                <TableHead>Order</TableHead>
                <TableHead className="text-right">Trigger</TableHead>
                <TableHead className="text-right">Fill</TableHead>
                <TableHead className="text-right">Pts</TableHead>
                <TableHead className="text-right">Qty</TableHead>
                <TableHead className="text-right">₹</TableHead>
                <TableHead className="text-right">Latency</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(data?.worstFills ?? []).map((f) => (
                <TableRow key={`${f.legId}-${f.phase}`}>
                  <TableCell className="tabular-nums">{f.date}</TableCell>
                  <TableCell>{aliasOf.get(f.brokerId) ?? f.brokerType}</TableCell>
                  <TableCell className="max-w-64 truncate font-mono text-xs" title={f.strategy}>
                    {f.strategy}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{f.symbol}</TableCell>
                  <TableCell>
                    <Badge variant="outline">
                      {f.phase} · {f.side}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{num(f.trigger)}</TableCell>
                  <TableCell className="text-right tabular-nums">{num(f.fill)}</TableCell>
                  <TableCell className="text-right tabular-nums">{num(f.points)}</TableCell>
                  <TableCell className="text-right tabular-nums">{f.qty}</TableCell>
                  <TableCell className="text-right font-medium tabular-nums text-rose-500">{inr(f.rupees)}</TableCell>
                  <TableCell className="text-right tabular-nums">{f.latencyMs != null ? `${(f.latencyMs / 1000).toFixed(1)}s` : "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}
