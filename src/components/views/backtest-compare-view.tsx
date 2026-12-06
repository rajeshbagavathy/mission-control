"use client";

import { ChevronDown, ChevronRight, FlaskConical, Loader2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { Fragment, useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { ErrorNote, Kpi, PageHeader } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetcher, send } from "@/lib/fetcher";
import { clock, inr, num, pnlClass } from "@/lib/format";
import type {
  AccountCompare,
  Breakdown,
  CompareReport,
  CompareSummary,
  ExecCompare,
  LegCompare,
  StrategyCompare,
  StrategyFlag,
} from "@/lib/server/services/backtest-compare";
import { cn } from "@/lib/utils";

interface ListResponse {
  reports: CompareSummary[];
  latestDate: string | null;
  brokers: { id: string; alias: string }[];
}

const FLAGS: Record<StrategyFlag, { label: string; className: string }> = {
  "no-live-trade": { label: "no live trade", className: "border-rose-500/50 text-rose-400" },
  "no-backtest-trade": { label: "no backtest trade", className: "border-rose-500/50 text-rose-400" },
  "not-traded": { label: "not traded", className: "text-muted-foreground" },
  "backtest-error": { label: "backtest missing", className: "border-rose-500/50 text-rose-400" },
  rejected: { label: "rejected", className: "border-rose-500/50 text-rose-400" },
  partial: { label: "partial fill", className: "border-amber-500/50 text-amber-400" },
  retried: { label: "retried", className: "border-amber-500/50 text-amber-400" },
  "fewer-lots": { label: "fewer lots", className: "border-amber-500/50 text-amber-400" },
  "strike-mismatch": { label: "strike differs", className: "border-amber-500/50 text-amber-400" },
  "entry-late": { label: "late entry", className: "border-sky-500/40 text-sky-400" },
  "exit-early": { label: "early exit", className: "border-sky-500/40 text-sky-400" },
  "exit-late": { label: "late exit", className: "border-sky-500/40 text-sky-400" },
};

const BREAKDOWN: { key: keyof Breakdown; label: string; hint: string }[] = [
  { key: "missedLots", label: "Lots not traded", hint: "Backtest P&L of planned lots that never filled (rejections, smaller retries)" },
  { key: "partialExecutions", label: "Partial / rejected executions", hint: "Executions where some legs didn't fill and the rest were squared off" },
  { key: "strikeMismatch", label: "Different strikes", hint: "Live legs at another strike than the backtest picked" },
  { key: "entrySlippage", label: "Entry price vs backtest", hint: "Same strike: slippage plus entry timing" },
  { key: "exitSlippage", label: "Exit price vs backtest", hint: "Same strike: slippage plus exit timing" },
  { key: "unmatchedLegs", label: "Legs on one side only", hint: "Re-entries or legs that happened only live or only in the backtest" },
];

const short = (key: string) => key.replace(/^.*?_([0-9a-f]{6,})_/, "$1_").replace(/_cas\d{8}/, "");

function delay(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "—";
  const a = Math.abs(Math.round(sec));
  const s = sec < 0 ? "-" : "+";
  if (a < 60) return `${s}${a}s`;
  if (a < 3600) return `${s}${Math.floor(a / 60)}m ${a % 60}s`;
  return `${s}${Math.floor(a / 3600)}h ${Math.floor((a % 3600) / 60)}m`;
}

const delayClass = (sec: number | null, warnAt: number) =>
  sec === null ? "text-muted-foreground" : Math.abs(sec) >= warnAt ? "text-amber-400" : "text-muted-foreground";

/** Per-unit slippage where positive means worse than the reference. */
function slip(n: number | null) {
  if (n === null) return <span className="text-muted-foreground">—</span>;
  return <span className={cn(n > 0.01 ? "text-rose-400" : n < -0.01 ? "text-emerald-400" : "text-muted-foreground")}>{num(n)}</span>;
}

export function BacktestCompareView() {
  const router = useRouter();
  const search = useSearchParams();
  const selectedId = search.get("id");
  const { data: list, error: listError, mutate: refreshList } = useSWR<ListResponse>("/api/backtest-compare", fetcher);
  const { data: one, error: reportError } = useSWR<{ report: CompareReport }>(selectedId ? `/api/backtest-compare?id=${selectedId}` : null, fetcher, {
    refreshInterval: (d) => (d?.report.status === "running" ? 2_000 : 0),
    onSuccess: (d) => {
      if (d.report.status !== "running") void refreshList();
    },
  });

  const [link, setLink] = useState("");
  const [date, setDate] = useState("");
  const [broker, setBroker] = useState("all");
  const [starting, setStarting] = useState(false);
  const effectiveDate = date || list?.latestDate || "";

  async function run() {
    if (!link.trim() || !effectiveDate) return;
    setStarting(true);
    try {
      const { report } = await send<{ report: CompareReport }>("/api/backtest-compare", "POST", { portfolio: link.trim(), date: effectiveDate, broker });
      router.replace(`/backtest-compare?id=${report.id}`);
      void refreshList();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  }

  const report = one?.report ?? null;

  return (
    <>
      <PageHeader
        title="Backtest vs live"
        description="Runs a fresh AlgoTest backtest of a portfolio for one day and compares it, leg by leg, with what actually executed."
      />
      <ErrorNote error={listError ?? reportError} />

      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 pt-6">
          <div className="flex min-w-80 flex-1 flex-col gap-1.5">
            <Label htmlFor="bc-link">Portfolio link</Label>
            <Input id="bc-link" placeholder="https://algotest.in/portfolio/edit/…" value={link} onChange={(e) => setLink(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="bc-date">Trading day</Label>
            <Input id="bc-date" type="date" value={effectiveDate} max={list?.latestDate ?? undefined} onChange={(e) => setDate(e.target.value)} className="w-44" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>Broker</Label>
            <Select value={broker} onValueChange={setBroker}>
              <SelectTrigger className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All accounts that traded it</SelectItem>
                {list?.brokers.map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {b.alias}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button onClick={run} disabled={starting || !link.trim() || !effectiveDate}>
            {starting ? <Loader2 className="animate-spin" /> : <FlaskConical />}
            Run comparison
          </Button>
          {list?.latestDate && (
            <p className="w-full text-xs text-muted-foreground">Backtest data is available up to {list.latestDate}. Each run starts a new backtest on AlgoTest.</p>
          )}
        </CardContent>
      </Card>

      {selectedId && !report && !reportError && <p className="mt-6 text-sm text-muted-foreground">Loading report…</p>}
      {report && <ReportView report={report} />}

      <RecentReports reports={list?.reports ?? []} selectedId={selectedId} onSelect={(id) => router.replace(`/backtest-compare?id=${id}`)} />
    </>
  );
}

function RecentReports({ reports, selectedId, onSelect }: { reports: CompareSummary[]; selectedId: string | null; onSelect: (id: string) => void }) {
  if (!reports.length) return null;
  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle>Saved comparisons</CardTitle>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Day</TableHead>
              <TableHead>Portfolio</TableHead>
              <TableHead>Accounts</TableHead>
              <TableHead className="text-right">Backtest (planned)</TableHead>
              <TableHead className="text-right">Live</TableHead>
              <TableHead>Run at</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {reports.map((r) => {
              const bt = r.accounts.reduce((s, a) => s + a.pnl.btPlanned, 0);
              const live = r.accounts.reduce((s, a) => s + a.pnl.live, 0);
              return (
                <TableRow key={r.id} onClick={() => onSelect(r.id)} className={cn("cursor-pointer", r.id === selectedId && "bg-muted/50")}>
                  <TableCell className="tabular-nums">{r.date}</TableCell>
                  <TableCell>{r.portfolioName ?? "…"}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {r.status === "error" ? <span className="text-rose-400">failed: {r.error}</span> : r.status === "running" ? "running…" : r.accounts.map((a) => a.alias).join(", ") || "no live trades"}
                  </TableCell>
                  <TableCell className={cn("text-right tabular-nums", pnlClass(bt))}>{r.status === "done" ? inr(bt) : "—"}</TableCell>
                  <TableCell className={cn("text-right tabular-nums", pnlClass(live))}>{r.status === "done" ? inr(live) : "—"}</TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">{clock(r.createdAt)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function ReportView({ report }: { report: CompareReport }) {
  if (report.status === "running") {
    return (
      <Card className="mt-6">
        <CardContent className="flex items-center gap-3 py-8 text-sm">
          <Loader2 className="size-4 animate-spin" />
          {report.portfolioName ?? "Portfolio"} · {report.date}: {report.step}…
        </CardContent>
      </Card>
    );
  }
  if (report.status === "error") {
    return <div className="mt-6 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-400">Comparison failed: {report.error}</div>;
  }
  const quota = report.quota;
  const unlimitedUntil = quota?.backtestUnlimited ? Date.parse(`${quota.backtestUnlimited}Z`) : null;
  return (
    <div className="mt-6 flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold">
          {report.portfolioName} · {report.date}
        </h2>
        <p className="text-sm text-muted-foreground">
          Backtest run at {clock(report.backtest?.ranAt)} with the portfolio&apos;s current settings · backtest P&L has no slippage, live P&L is before charges
          {quota &&
            (unlimitedUntil && report.backtest && unlimitedUntil > Date.parse(report.backtest.ranAt)
              ? ` · unlimited backtests until ${new Date(unlimitedUntil).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" })}`
              : ` · backtests used today ${quota.backtestCount}/${quota.backtestQuota}, ${quota.backtestPaid} paid left`)}
        </p>
      </div>
      {!report.accounts.length && <p className="text-sm text-muted-foreground">No account traded this portfolio on {report.date}.</p>}
      {report.accounts.length === 1 ? (
        <AccountView account={report.accounts[0]} />
      ) : report.accounts.length > 1 ? (
        <Tabs defaultValue={report.accounts[0].brokerId}>
          <TabsList>
            {report.accounts.map((a) => (
              <TabsTrigger key={a.brokerId} value={a.brokerId}>
                {a.alias}
              </TabsTrigger>
            ))}
          </TabsList>
          {report.accounts.map((a) => (
            <TabsContent key={a.brokerId} value={a.brokerId}>
              <AccountView account={a} />
            </TabsContent>
          ))}
        </Tabs>
      ) : null}
    </div>
  );
}

function AccountView({ account: a }: { account: AccountCompare }) {
  const diff = a.pnl.live - a.pnl.btPlanned;
  const s = a.stats;
  const attention = a.strategies.filter((x) => x.flags.some((f) => f !== "not-traded"));
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Kpi label="Backtest @ planned lots" value={inr(a.pnl.btPlanned)} valueClassName={pnlClass(a.pnl.btPlanned)} sub="what the plan would have made" />
        <Kpi label="Backtest @ filled lots" value={inr(a.pnl.btFilled)} valueClassName={pnlClass(a.pnl.btFilled)} sub="same lots as fully filled live executions" />
        <Kpi label="Live P&L" value={inr(a.pnl.live)} valueClassName={pnlClass(a.pnl.live)} sub={`${s.executions} executions on ${a.alias}`} />
        <Kpi label="Live minus backtest" value={inr(diff)} valueClassName={pnlClass(diff)} sub={`vs filled lots ${inr(a.pnl.live - a.pnl.btFilled)}`} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Where the difference came from</CardTitle>
            <CardDescription>Live minus backtest at planned lots, split by cause. The parts add up to {inr(diff)}.</CardDescription>
          </CardHeader>
          <CardContent>
            <BreakdownBars breakdown={a.breakdown} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Execution quality</CardTitle>
            <CardDescription>Averages over legs of fully filled executions. Slippage is per unit; positive = worse than the reference.</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
            <Metric label="Avg entry delay vs backtest" value={delay(s.avgEntryDelaySec)} />
            <Metric label="Avg exit delay vs backtest" value={delay(s.avgExitDelaySec)} />
            <Metric label="Avg entry slippage vs backtest" value={slip(s.avgEntrySlip)} />
            <Metric label="Avg exit slippage vs backtest" value={slip(s.avgExitSlip)} />
            <Metric label="Avg signal → fill slippage" value={slip(s.avgSignalSlip)} />
            <Metric label="Strategies traded" value={`${s.traded} of ${s.strategies}`} />
            <Metric label="Rejected / partial executions" value={`${s.rejectedExecutions} / ${s.partialExecutions}`} warn={s.rejectedExecutions + s.partialExecutions > 0} />
            <Metric label="Strategies retried" value={s.retriedStrategies} warn={s.retriedStrategies > 0} />
            <Metric label="Legs at a different strike" value={s.strikeMismatches} warn={s.strikeMismatches > 0} />
            <Metric label="No live / no backtest trade" value={`${s.noLiveTrade} / ${s.noBacktestTrade}`} warn={s.noLiveTrade + s.noBacktestTrade > 0} />
          </CardContent>
        </Card>
      </div>

      {attention.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Needs attention</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {attention.map((x) => (
              <div key={x.strategyId} className="flex flex-wrap items-baseline gap-2">
                <span className="font-mono text-xs">{short(x.key)}</span>
                <FlagBadges flags={x.flags} />
                <span className="text-muted-foreground">{explain(x)}</span>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Strategies</CardTitle>
          <CardDescription>Click a row for every execution and leg against the backtest.</CardDescription>
        </CardHeader>
        <CardContent>
          <StrategyTable rows={a.strategies} />
          {a.otherExecutions.length > 0 && (
            <p className="mt-3 text-xs text-muted-foreground">Also traded on this account that day, outside this portfolio (not compared): {a.otherExecutions.join(", ")}.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function explain(x: StrategyCompare): string {
  const parts: string[] = [];
  if (x.flags.includes("no-live-trade")) parts.push(`backtest traded (${inr(x.pnl.btPlanned)} at ${x.plannedLots} lots) but nothing executed live`);
  if (x.flags.includes("no-backtest-trade")) parts.push("traded live but the backtest took no trade");
  if (x.flags.includes("backtest-error")) parts.push("no backtest result for this strategy");
  const rejected = x.executions.filter((e) => e.outcome === "rejected").length;
  const partial = x.executions.filter((e) => e.outcome === "partial").length;
  if (x.executions.length > 1) parts.push(`${x.executions.length} executions (${[rejected && `${rejected} rejected`, partial && `${partial} partial`].filter(Boolean).join(", ") || "all filled"})`);
  else if (rejected) parts.push("execution rejected");
  else if (partial) parts.push("only some legs filled");
  if (x.flags.includes("fewer-lots")) parts.push(`filled ${x.filledLots} of ${x.plannedLots} lots`);
  const legs = x.executions.flatMap((e) => e.legs);
  const mism = legs.filter((l) => l.strikeMatch === false);
  if (mism.length) parts.push(`strikes ${mism.map((l) => `${l.option} ${l.strike} vs ${l.bt?.strike}`).join(", ")}`);
  const clean = x.executions.filter((e) => e.outcome === "filled").flatMap((e) => e.legs);
  const late = clean.filter((l) => (l.entryDelaySec ?? 0) > 60);
  if (late.length) parts.push(`entry ${late.map((l) => `${l.option} ${delay(l.entryDelaySec)}`).join(", ")} after backtest`);
  const exits = clean.filter((l) => l.exitDelaySec !== null && Math.abs(l.exitDelaySec) > 300);
  if (exits.length) parts.push(`exit ${exits.map((l) => `${l.option} ${delay(l.exitDelaySec)}`).join(", ")} vs backtest`);
  return parts.join(" · ");
}

function Metric({ label, value, warn }: { label: string; value: React.ReactNode; warn?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-2 border-b border-border/40 py-1">
      <span className="text-muted-foreground">{label}</span>
      <span className={cn("tabular-nums", warn && "text-amber-400")}>{value}</span>
    </div>
  );
}

function BreakdownBars({ breakdown }: { breakdown: Breakdown }) {
  const max = Math.max(1, ...BREAKDOWN.map((b) => Math.abs(breakdown[b.key])));
  return (
    <div className="flex flex-col gap-2.5">
      {BREAKDOWN.map((b) => {
        const v = breakdown[b.key];
        return (
          <div key={b.key} title={b.hint}>
            <div className="flex items-baseline justify-between text-sm">
              <span>{b.label}</span>
              <span className={cn("tabular-nums", pnlClass(v))}>{inr(v)}</span>
            </div>
            <div className="mt-1 h-1.5 rounded-full bg-muted">
              <div className={cn("h-1.5 rounded-full", v < 0 ? "bg-rose-500/70" : "bg-emerald-500/70")} style={{ width: `${(Math.abs(v) / max) * 100}%` }} />
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">{b.hint}</p>
          </div>
        );
      })}
    </div>
  );
}

function FlagBadges({ flags }: { flags: StrategyFlag[] }) {
  return (
    <span className="inline-flex flex-wrap gap-1">
      {flags.map((f) => (
        <Badge key={f} variant="outline" className={cn("px-1.5 py-0 text-[11px]", FLAGS[f].className)}>
          {FLAGS[f].label}
        </Badge>
      ))}
    </span>
  );
}

function StrategyTable({ rows }: { rows: StrategyCompare[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const total = rows.reduce((t, r) => ({ bp: t.bp + r.pnl.btPlanned, bf: t.bf + r.pnl.btFilled, l: t.l + r.pnl.live }), { bp: 0, bf: 0, l: 0 });
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-6" />
          <TableHead>Strategy</TableHead>
          <TableHead className="text-right">Lots</TableHead>
          <TableHead>Backtest</TableHead>
          <TableHead>Live</TableHead>
          <TableHead className="text-right">BT @ planned</TableHead>
          <TableHead className="text-right">BT @ filled</TableHead>
          <TableHead className="text-right">Live P&L</TableHead>
          <TableHead className="text-right">Diff</TableHead>
          <TableHead>Flags</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => {
          const isOpen = open === r.strategyId;
          const d = r.pnl.live - r.pnl.btPlanned;
          return (
            <Fragment key={r.strategyId}>
              <TableRow className="cursor-pointer" onClick={() => setOpen(isOpen ? null : r.strategyId)}>
                <TableCell>{isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</TableCell>
                <TableCell className="font-mono text-xs" title={r.name}>
                  {short(r.key)}
                </TableCell>
                <TableCell className={cn("text-right tabular-nums", r.filledLots < r.plannedLots && "text-amber-400")}>
                  {r.filledLots}/{r.plannedLots}
                </TableCell>
                <TableCell className="tabular-nums text-muted-foreground">{r.backtest ? `${r.backtest.entryTime.slice(0, 5)} → ${r.backtest.exitTime.slice(0, 5)}` : "no trade"}</TableCell>
                <TableCell className="tabular-nums text-muted-foreground">{r.live.entryTime ? `${r.live.entryTime.slice(0, 5)} → ${r.live.exitTime?.slice(0, 5) ?? "open"}` : "no trade"}</TableCell>
                <TableCell className={cn("text-right tabular-nums", pnlClass(r.pnl.btPlanned))}>{inr(r.pnl.btPlanned)}</TableCell>
                <TableCell className={cn("text-right tabular-nums", pnlClass(r.pnl.btFilled))}>{inr(r.pnl.btFilled)}</TableCell>
                <TableCell className={cn("text-right tabular-nums", pnlClass(r.pnl.live))}>{inr(r.pnl.live)}</TableCell>
                <TableCell className={cn("text-right tabular-nums", pnlClass(d))}>{inr(d)}</TableCell>
                <TableCell>
                  <FlagBadges flags={r.flags} />
                </TableCell>
              </TableRow>
              {isOpen && (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={10} className="bg-muted/20 p-4">
                    <StrategyDetail row={r} />
                  </TableCell>
                </TableRow>
              )}
            </Fragment>
          );
        })}
      </TableBody>
      <TableFooter>
        <TableRow>
          <TableCell colSpan={5}>{rows.length} strategies</TableCell>
          <TableCell className={cn("text-right tabular-nums", pnlClass(total.bp))}>{inr(total.bp)}</TableCell>
          <TableCell className={cn("text-right tabular-nums", pnlClass(total.bf))}>{inr(total.bf)}</TableCell>
          <TableCell className={cn("text-right tabular-nums", pnlClass(total.l))}>{inr(total.l)}</TableCell>
          <TableCell className={cn("text-right tabular-nums", pnlClass(total.l - total.bp))}>{inr(total.l - total.bp)}</TableCell>
          <TableCell />
        </TableRow>
      </TableFooter>
    </Table>
  );
}

function StrategyDetail({ row: r }: { row: StrategyCompare }) {
  return (
    <div className="flex flex-col gap-4">
      <div>
        <p className="mb-1 text-xs font-medium text-muted-foreground">
          Backtest (per lot{r.backtest ? `, spot ${num(r.backtest.spotAtEntry)} → ${num(r.backtest.spotAtExit)}` : ""})
        </p>
        {r.backtest ? (
          <div className="flex flex-wrap gap-x-6 gap-y-1 font-mono text-xs">
            {r.backtest.legs.map((l, i) => (
              <span key={i}>
                {l.side} {l.option} {l.strike}: {l.entryTime.slice(0, 5)} @ {num(l.entryPrice)} → {l.exitTime.slice(0, 5)} @ {num(l.exitPrice)}{" "}
                <span className={pnlClass(l.perLotPnl)}>{inr(l.perLotPnl)}</span>
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">The backtest took no trade on this day.</p>
        )}
      </div>
      {r.executions.length ? (
        r.executions.map((e) => <ExecutionDetail key={e.id} exec={e} />)
      ) : (
        <p className="text-xs text-rose-400">No live execution on this account.</p>
      )}
    </div>
  );
}

const OUTCOME: Record<ExecCompare["outcome"], string> = {
  filled: "border-emerald-500/40 text-emerald-400",
  partial: "border-amber-500/50 text-amber-400",
  rejected: "border-rose-500/50 text-rose-400",
};

function ExecutionDetail({ exec: e }: { exec: ExecCompare }) {
  return (
    <div>
      <p className="mb-1 flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium">Attempt {e.attempt}</span>
        <span className="text-muted-foreground">activated {e.createdAt} · {e.lots} lots · {e.status}</span>
        <Badge variant="outline" className={cn("px-1.5 py-0 text-[11px]", OUTCOME[e.outcome])}>
          {e.outcome}
        </Badge>
        <span className={cn("tabular-nums", pnlClass(e.livePnl))}>{inr(e.livePnl)}</span>
      </p>
      <Table className="text-xs">
        <TableHeader>
          <TableRow>
            <TableHead>Leg</TableHead>
            <TableHead className="text-right">Lots</TableHead>
            <TableHead>Entry live</TableHead>
            <TableHead>Entry BT</TableHead>
            <TableHead className="text-right">Δt</TableHead>
            <TableHead className="text-right">Slip/u</TableHead>
            <TableHead className="text-right">Signal→fill</TableHead>
            <TableHead>Exit live</TableHead>
            <TableHead>Exit BT</TableHead>
            <TableHead className="text-right">Δt</TableHead>
            <TableHead className="text-right">Slip/u</TableHead>
            <TableHead className="text-right">Live P&L</TableHead>
            <TableHead className="text-right">BT same lots</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {e.legs.map((l) => (
            <LegRow key={l.legId} leg={l} />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function LegRow({ leg: l }: { leg: LegCompare }) {
  const name = (
    <span className="font-mono">
      {l.side === "Sell" ? "S" : "B"} {l.option} {l.strike}
      {l.strikeMatch === false && <span className="ml-1 text-amber-400">(BT {l.bt?.strike})</span>}
    </span>
  );
  if (l.status !== "filled") {
    return (
      <TableRow>
        <TableCell>{name}</TableCell>
        <TableCell className="text-right tabular-nums">{l.lots}</TableCell>
        <TableCell colSpan={11} className={l.status === "not-filled" ? "text-rose-400" : "text-muted-foreground"}>
          {l.status === "not-filled"
            ? `Entry not filled - signal at ${l.notFilledTrigger?.time} @ ${num(l.notFilledTrigger?.price)}`
            : "Re-entry armed but never triggered"}
        </TableCell>
      </TableRow>
    );
  }
  return (
    <TableRow>
      <TableCell>{name}</TableCell>
      <TableCell className="text-right tabular-nums">{l.lots}</TableCell>
      <TableCell className="tabular-nums">
        {l.entry?.time} @ {num(l.entry?.price)}
      </TableCell>
      <TableCell className="tabular-nums text-muted-foreground">{l.bt ? `${l.bt.entryTime} @ ${num(l.bt.entryPrice)}` : "—"}</TableCell>
      <TableCell className={cn("text-right tabular-nums", delayClass(l.entryDelaySec, 60))}>{delay(l.entryDelaySec)}</TableCell>
      <TableCell className="text-right tabular-nums">{slip(l.entrySlip)}</TableCell>
      <TableCell className="text-right tabular-nums">{slip(l.entrySignalSlip)}</TableCell>
      <TableCell className="tabular-nums">
        {l.exit ? `${l.exit.time} @ ${num(l.exit.price)}` : "—"}
        {l.forcedExit && <span className="ml-1 text-amber-400">(forced)</span>}
      </TableCell>
      <TableCell className="tabular-nums text-muted-foreground">{l.bt ? `${l.bt.exitTime} @ ${num(l.bt.exitPrice)}` : "—"}</TableCell>
      <TableCell className={cn("text-right tabular-nums", delayClass(l.exitDelaySec, 300))}>{delay(l.exitDelaySec)}</TableCell>
      <TableCell className="text-right tabular-nums">{slip(l.exitSlip)}</TableCell>
      <TableCell className={cn("text-right tabular-nums", pnlClass(l.livePnl))}>{inr(l.livePnl)}</TableCell>
      <TableCell className={cn("text-right tabular-nums", pnlClass(l.btPnlSameLots))}>{inr(l.btPnlSameLots)}</TableCell>
    </TableRow>
  );
}
