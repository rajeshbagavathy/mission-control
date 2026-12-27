"use client";

import { AlertTriangle, CheckCircle2, RefreshCw, TrendingDown, TrendingUp } from "lucide-react";
import useSWR from "swr";

import { ErrorNote, PageHeader } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fetcher } from "@/lib/fetcher";
import { clock, inr, num, pct, pnlClass } from "@/lib/format";
import type { RiskReport, SideSummary, Technicals, TickerRisk, Tone } from "@/lib/server/services/risk";
import { cn } from "@/lib/utils";

const shortName = (name: string) => name.replace(/_cas\d{8}/, "");
const pts = (n: number) => Math.round(n).toLocaleString("en-IN");
const signedPct = (n: number, digits = 2) => `${n > 0 ? "+" : ""}${n.toFixed(digits)}%`;

export const TONE_STYLE: Record<Tone, { box: string; text: string; icon: typeof AlertTriangle }> = {
  ok: { box: "border-emerald-500/30 bg-emerald-500/10", text: "text-emerald-400", icon: CheckCircle2 },
  warn: { box: "border-amber-500/40 bg-amber-500/10", text: "text-amber-400", icon: AlertTriangle },
  bad: { box: "border-rose-500/40 bg-rose-500/10", text: "text-rose-400", icon: AlertTriangle },
};

const BIAS_STYLE: Record<Technicals["bias"], string> = {
  bullish: "border-emerald-500/40 text-emerald-400",
  bearish: "border-rose-500/40 text-rose-400",
  sideways: "border-muted-foreground/40 text-muted-foreground",
};

export function RiskView() {
  const { data, error, isLoading, isValidating, mutate } = useSWR<RiskReport>("/api/risk", fetcher, {
    refreshInterval: (d) => (d?.marketOpen ? 60_000 : 0),
    keepPreviousData: true,
  });
  const maxMove = data?.moves.at(-1) ?? 3;

  return (
    <>
      <PageHeader
        title="Risk"
        description={
          <>
            Today&apos;s open legs repriced as if the index moved now, with each leg&apos;s live AlgoTest SL applied (a leg is taken out at its SL
            once its price crosses it). Volatility is held flat and strategy-level profit locks are ignored, so real losses on a fast move can be
            larger. {data && <>Updated {clock(data.asOf)}.</>}
          </>
        }
      >
        <Button variant="outline" size="sm" onClick={() => mutate()} disabled={isValidating}>
          <RefreshCw className={cn(isValidating && "animate-spin")} />
          Refresh
        </Button>
      </PageHeader>
      <ErrorNote error={error} />
      {data?.errors.map((e) => (
        <p key={e} className="mb-2 text-sm text-amber-400">
          {e}
        </p>
      ))}

      {isLoading || !data ? (
        <Skeleton className="h-96 rounded-xl" />
      ) : !data.tickers.length ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">No open option legs right now.</CardContent>
        </Card>
      ) : (
        <div className="flex min-w-0 flex-col gap-4">
          <AccountsCard data={data} />
          {data.tickers.map((t) => (
            <TickerCard key={t.ticker} t={t} maxMove={maxMove} />
          ))}
        </div>
      )}
    </>
  );
}

function AccountsCard({ data }: { data: RiskReport }) {
  const worst = (loss: number, share: number | null) => (
    <span className={cn("tabular-nums", share !== null && share >= data.alertPct ? "font-medium text-rose-400" : loss < 0 && "text-amber-400")}>
      {loss < 0 ? inr(loss) : "no loss"}
      {share !== null && loss < 0 && <span className="ml-1 text-xs text-muted-foreground">({pct(share)} of capital)</span>}
    </span>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>By account</CardTitle>
        <CardDescription>
          Largest loss from here within a {data.moves.at(-1)}% move on that account&apos;s own index. Flagged when it reaches {data.alertPct}% of the
          account&apos;s capital.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Account</TableHead>
              <TableHead className="text-right">Capital</TableHead>
              <TableHead className="text-right">Open MTM</TableHead>
              <TableHead className="text-right">
                <TrendingUp className="mr-1 inline size-3.5" />
                Worst on a rally
              </TableHead>
              <TableHead className="text-right">
                <TrendingDown className="mr-1 inline size-3.5" />
                Worst on a fall
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.accounts.map((a) => (
              <TableRow key={a.brokerId}>
                <TableCell>{a.alias}</TableCell>
                <TableCell className="text-right tabular-nums">{inr(a.capital)}</TableCell>
                <TableCell className={cn("text-right tabular-nums", pnlClass(a.mtm))}>{inr(a.mtm)}</TableCell>
                <TableCell className="text-right">{worst(a.worstUp, a.worstUpPct)}</TableCell>
                <TableCell className="text-right">{worst(a.worstDown, a.worstDownPct)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function TickerCard({ t, maxMove }: { t: TickerRisk; maxMove: number }) {
  const tone = TONE_STYLE[t.verdict.tone];
  const change = t.prevClose ? ((t.spot - t.prevClose) / t.prevClose) * 100 : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {t.ticker}
          <span className="tabular-nums">{pts(t.spot)}</span>
          {change !== null && <span className={cn("text-sm font-normal tabular-nums", pnlClass(change))}>{signedPct(change)}</span>}
          <Badge variant="outline">
            {t.lean.side === "balanced" ? "balanced" : `exposed to a ${t.lean.side}`}
          </Badge>
          {t.technicals && (
            <Badge variant="outline" className={BIAS_STYLE[t.technicals.bias]}>
              {t.technicals.bias}
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          {t.legs.length} open leg{t.legs.length === 1 ? "" : "s"} · open MTM <span className={pnlClass(t.mtm)}>{inr(t.mtm)}</span> · booked{" "}
          <span className={pnlClass(t.booked)}>{inr(t.booked)}</span>
          {t.waitingLegs > 0 && <> · {t.waitingLegs} leg(s) armed but not entered (they would add exposure if triggered)</>}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className={cn("flex items-start gap-2 rounded-md border px-3 py-2 text-sm", tone.box)}>
          <tone.icon className={cn("mt-0.5 size-4 shrink-0", tone.text)} />
          <span>{t.verdict.text}</span>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <SideBox title={`If ${t.ticker} rises`} icon={TrendingUp} s={t.up} ticker={t.ticker} maxMove={maxMove} per1Pct={-t.lean.per1PctUp} />
          <SideBox title={`If ${t.ticker} falls`} icon={TrendingDown} s={t.down} ticker={t.ticker} maxMove={maxMove} per1Pct={-t.lean.per1PctDown} />
          <TechnicalsBox t={t.technicals} spot={t.spot} />
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <LadderTable t={t} />
          <LegsTable t={t} />
        </div>
      </CardContent>
    </Card>
  );
}

function SideBox({
  title,
  icon: Icon,
  s,
  ticker,
  maxMove,
  per1Pct,
}: {
  title: string;
  icon: typeof TrendingUp;
  s: SideSummary;
  ticker: string;
  maxMove: number;
  per1Pct: number;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
      <div className="flex items-center gap-2 font-medium">
        <Icon className="size-4" />
        {title}
      </div>
      <Row label="First SL hit at">
        {s.firstSl ? (
          <span title={`${s.firstSl.alias} · ${s.firstSl.strategy}`}>
            {pts(s.firstSl.spot)}{" "}
            <span className="text-muted-foreground">
              ({s.firstSl.points > 0 ? "+" : ""}
              {pts(s.firstSl.points)} pts, {signedPct(s.firstSl.pct)})
            </span>
          </span>
        ) : (
          <span className="text-muted-foreground">none within 10%</span>
        )}
      </Row>
      <Row label={`SLs hit within ${maxMove}%`}>{s.slWithin}</Row>
      <Row label="P&L change on a 1% move">
        <span className={pnlClass(per1Pct)}>{inr(per1Pct)}</span>
      </Row>
      <Row label="Worst from here">
        {s.worst < 0 ? (
          <span className="text-rose-400">
            {inr(s.worst)} <span className="text-muted-foreground">at {signedPct(s.worstAtPct ?? 0, 2)}</span>
          </span>
        ) : (
          <span className="text-emerald-400">no loss within {maxMove}%</span>
        )}
      </Row>
      <p className="text-xs text-muted-foreground">
        {s.worst < 0
          ? `Once the SLs on this side are hit, further ${ticker} moves stop adding losses on those legs.`
          : "The position gains on this side."}
      </p>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right tabular-nums">{children}</span>
    </div>
  );
}

function TechnicalsBox({ t, spot }: { t: Technicals | null; spot: number }) {
  if (!t) return <div className="rounded-lg border p-3 text-sm text-muted-foreground">Index candles unavailable.</div>;
  const level = (label: string, v: number | null) =>
    v === null ? null : (
      <Row label={label}>
        {pts(v)} <span className={cn("text-xs", spot >= v ? "text-emerald-400" : "text-rose-400")}>({spot >= v ? "+" : ""}{pts(spot - v)})</span>
      </Row>
    );
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border p-3 text-sm">
      <div className="mb-1 flex items-center justify-between font-medium">
        Technicals
        <Badge variant="outline" className={BIAS_STYLE[t.bias]}>
          {t.bias} ({t.score > 0 ? "+" : ""}
          {t.score})
        </Badge>
      </div>
      {level("Today's high", t.high)}
      {level("Today's low", t.low)}
      {level("Opening range high", t.orHigh)}
      {level("Opening range low", t.orLow)}
      {level("Yesterday's close", t.prevClose)}
      {level("Yesterday's high", t.prevHigh)}
      {level("Yesterday's low", t.prevLow)}
      {level("20-EMA (5-min)", t.ema20)}
      {level("50-EMA (5-min)", t.ema50)}
      <ul className="mt-1 list-disc pl-4 text-xs text-muted-foreground">
        {t.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
    </div>
  );
}

function LadderTable({ t }: { t: TickerRisk }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Move</TableHead>
          <TableHead className="text-right">{t.ticker}</TableHead>
          <TableHead className="text-right">SLs hit</TableHead>
          <TableHead className="text-right">vs now</TableHead>
          <TableHead className="text-right">Day P&amp;L</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {[...t.ladder].reverse().map((p) => (
          <TableRow key={p.movePct} className={cn(p.movePct === 0 && "bg-muted/40 font-medium")}>
            <TableCell className="tabular-nums">{p.movePct === 0 ? "now" : signedPct(p.movePct)}</TableCell>
            <TableCell className="text-right tabular-nums">{p.spot !== null ? pts(p.spot) : "—"}</TableCell>
            <TableCell className={cn("text-right tabular-nums", p.slHit > 0 && "text-amber-400")}>
              {p.slHit}/{t.legs.filter((l) => l.sl !== null).length}
            </TableCell>
            <TableCell className={cn("text-right tabular-nums", pnlClass(p.change))}>{p.movePct === 0 ? "—" : inr(p.change)}</TableCell>
            <TableCell className={cn("text-right tabular-nums", pnlClass(p.dayPnl))}>{inr(p.dayPnl)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function LegsTable({ t }: { t: TickerRisk }) {
  return (
    <div className="max-h-[28rem] overflow-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Account</TableHead>
            <TableHead>Leg</TableHead>
            <TableHead className="text-right">Qty</TableHead>
            <TableHead className="text-right">Entry</TableHead>
            <TableHead className="text-right">LTP</TableHead>
            <TableHead className="text-right">SL</TableHead>
            <TableHead className="text-right">SL hit at</TableHead>
            <TableHead className="text-right">P&amp;L at SL</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {t.legs.map((l, i) => (
            <TableRow key={`${l.executionId}|${l.symbol}|${i}`}>
              <TableCell className="whitespace-nowrap text-xs">{l.alias.split(" ")[0]}</TableCell>
              <TableCell className="font-mono text-xs" title={shortName(l.strategy)}>
                {l.side === -1 ? "S" : "B"} {l.strike} {l.kind}
              </TableCell>
              <TableCell className="text-right tabular-nums">{l.qty}</TableCell>
              <TableCell className="text-right tabular-nums">{num(l.entry)}</TableCell>
              <TableCell className="text-right tabular-nums">{num(l.ltp)}</TableCell>
              <TableCell
                className={cn("text-right tabular-nums", l.sl === null && l.side === -1 && "text-rose-400")}
                title={l.initialSl !== null && l.sl !== null && Math.abs(l.initialSl - l.sl) > 0.01 ? `trailed from ${num(l.initialSl)}` : undefined}
              >
                {l.sl !== null ? num(l.sl) : "none"}
                {l.initialSl !== null && l.sl !== null && Math.abs(l.initialSl - l.sl) > 0.01 && <span className="ml-0.5 text-xs text-sky-400">↓</span>}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {l.triggerSpot !== null ? (
                  <>
                    {pts(l.triggerSpot)} <span className="text-xs text-muted-foreground">({signedPct(l.triggerPct ?? 0)})</span>
                  </>
                ) : (
                  "—"
                )}
              </TableCell>
              <TableCell className={cn("text-right tabular-nums", pnlClass(l.lossAtSl ?? 0))}>{inr(l.lossAtSl)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
