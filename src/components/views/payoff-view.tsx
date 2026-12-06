"use client";

import { History, Pause, Play, Radio, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";

import { BrokerFilter } from "@/components/broker-filter";
import { ErrorNote, Kpi, PageHeader } from "@/components/kpi";
import type { StatusResponse } from "@/components/status-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { PayoffChart } from "@/components/views/payoff-chart";
import { MarketMapChart, type OiMode } from "@/components/views/market-map";
import { fetcher } from "@/lib/fetcher";
import { BROKER_COLORS, inr, inrCompact, num, pct, pnlClass } from "@/lib/format";
import type { LevelGroup, MarketMap } from "@/lib/server/services/market-map";
import type { PayoffResponse } from "@/lib/server/services/payoff";
import { cn } from "@/lib/utils";

const RANGES = [1, 1.5, 2, 3, 5, 8];
const PLAY_SPEEDS = [1, 3, 5] as const;
type PlaySpeed = (typeof PLAY_SPEEDS)[number];
/** Wall-clock ms between scrubber steps while playing. */
const PLAY_TICK_MS = 500;
const LEVEL_GROUPS: { id: LevelGroup; label: string }[] = [
  { id: "day", label: "Day levels" },
  { id: "sl", label: "Our SLs" },
  { id: "oi", label: "OI walls" },
  { id: "be", label: "Breakevens" },
  { id: "em", label: "Straddle" },
];

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toHhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function PayoffView() {
  const { data: status } = useSWR<StatusResponse>("/api/status", fetcher, { refreshInterval: 30_000 });
  const [ticker, setTicker] = useState<string | null>(null);
  const [brokers, setBrokers] = useState<string[]>([]);
  const [modeChoice, setModeChoice] = useState<"live" | "replay" | null>(null);
  const [range, setRange] = useState(2);
  const [rawAt, setAt] = useState("12:00");
  const [rawDraftAt, setDraftAt] = useState("12:00");
  const [atTouched, setAtTouched] = useState(false);
  const [session, setSession] = useState<{ first: string; last: string } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<PlaySpeed>(1);
  const clamp = (v: string) => (session ? toHhmm(Math.min(Math.max(toMin(v), toMin(session.first)), toMin(session.last))) : v);
  const at = clamp(rawAt);
  const draftAt = clamp(rawDraftAt);

  // Outside market hours nothing is open, so default to replaying today's session.
  const mode = modeChoice ?? (status && !status.marketOpen ? "replay" : "live");

  const params = new URLSearchParams({ range: String(range) });
  if (ticker) params.set("ticker", ticker);
  if (brokers.length) params.set("brokers", brokers.join(","));
  if (mode === "replay") params.set("at", at);
  const { data, error, isLoading, isValidating, mutate } = useSWR<PayoffResponse>(
    status ? `/api/payoff?${params}` : null,
    fetcher,
    {
      refreshInterval: mode === "live" ? 5_000 : 0,
      keepPreviousData: true,
      onSuccess: (d) => {
        if (d.sessionRange && (d.sessionRange.first !== session?.first || d.sessionRange.last !== session?.last)) setSession(d.sessionRange);
        // After full SL/exit, default scrubber lands past the book — jump to peak open legs once.
        if (!atTouched && d.suggestedAt && mode === "replay" && !(d.legs?.length) && d.suggestedAt !== rawAt) {
          setAt(d.suggestedAt);
          setDraftAt(d.suggestedAt);
        }
      },
    },
  );

  const colorOf = useMemo(
    () => new Map((data?.brokers ?? []).map((b, i) => [b.id, BROKER_COLORS[i % BROKER_COLORS.length]])),
    [data?.brokers],
  );
  const p = data?.payoff;
  const [chartView, setChartView] = useState<"map" | "classic">("map");
  const [levelGroups, setLevelGroups] = useState<LevelGroup[]>(["day", "sl", "oi", "be", "em"]);
  const [oiMode, setOiMode] = useState<OiMode>("oi");
  const mapParams = new URLSearchParams();
  if (data?.ticker) mapParams.set("ticker", data.ticker);
  if (brokers.length) mapParams.set("brokers", brokers.join(","));
  if (mode === "replay") mapParams.set("at", at);
  if (p) mapParams.set("expiry", String(p.targetExpiryMs));
  const map = useSWR<MarketMap>(chartView === "map" && data?.ticker && p ? `/api/payoff/market?${mapParams}` : null, fetcher, {
    refreshInterval: mode === "live" ? 15_000 : 0,
    keepPreviousData: true,
  });
  const openMtm = (data?.legs ?? []).reduce((s, l) => s + l.mtm, 0);
  const theta = useMemo(() => thetaView(data), [data]);

  const draftAtRef = useRef(draftAt);
  draftAtRef.current = draftAt;

  // Replay scrubber: each tick advances `speed` session-minutes (1x / 3x / 5x).
  useEffect(() => {
    if (!playing || !session) return;
    const last = toMin(session.last);
    const id = window.setInterval(() => {
      const next = Math.min(toMin(draftAtRef.current) + speed, last);
      const hhmm = toHhmm(next);
      draftAtRef.current = hhmm;
      setAtTouched(true);
      setDraftAt(hhmm);
      setAt(hhmm);
      if (next >= last) setPlaying(false);
    }, PLAY_TICK_MS);
    return () => window.clearInterval(id);
  }, [playing, speed, session]);

  useEffect(() => {
    if (mode === "live" && playing) setPlaying(false);
  }, [mode, playing]);

  function togglePlay() {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (!session) return;
    setModeChoice("replay");
    setAtTouched(true);
    // Each Play run walks the session from the first trade through to the last.
    setAt(session.first);
    setDraftAt(session.first);
    setPlaying(true);
  }

  return (
    <>
      <PageHeader
        title="Payoff"
        description={
          data
            ? `${data.ticker ?? "No positions"} · combined across ${brokers.length ? brokers.length : "all"} broker accounts · prices ${data.priceSource}`
            : "Combined payoff of open positions"
        }
      >
        <Button variant="outline" size="sm" onClick={() => mutate()} disabled={isValidating}>
          <RefreshCw className={cn(isValidating && "animate-spin")} />
          Refresh
        </Button>
      </PageHeader>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          value={mode}
          onValueChange={(v) => {
            if (!v) return;
            setPlaying(false);
            setModeChoice(v as "live" | "replay");
          }}
        >
          <ToggleGroupItem value="live" className="gap-1.5 px-3">
            <Radio /> Live
          </ToggleGroupItem>
          <ToggleGroupItem value="replay" className="gap-1.5 px-3">
            <History /> Replay today
          </ToggleGroupItem>
        </ToggleGroup>

        <Select value={data?.ticker ?? ""} onValueChange={setTicker} disabled={!data?.tickers.length}>
          <SelectTrigger size="sm" className="w-48">
            <SelectValue placeholder="Underlying" />
          </SelectTrigger>
          <SelectContent>
            {(data?.tickers ?? []).map((t) => (
              <SelectItem key={t.ticker} value={t.ticker}>
                {t.ticker} <span className="text-muted-foreground">· {t.openLegs} open</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={String(range)} onValueChange={(v) => setRange(Number(v))}>
          <SelectTrigger size="sm" className="w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {RANGES.map((r) => (
              <SelectItem key={r} value={String(r)}>
                ±{r}%
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <BrokerFilter brokers={data?.brokers ?? []} value={brokers} onChange={setBrokers} />
      </div>

      {(mode === "replay" || playing) && session && (
        <Card size="sm" className="mb-4">
          <CardContent className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={togglePlay} aria-label={playing ? "Pause replay" : "Play replay"}>
              {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
              {playing ? "Pause" : "Play"}
            </Button>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              value={String(speed)}
              onValueChange={(v) => v && setSpeed(Number(v) as PlaySpeed)}
              aria-label="Replay speed in session minutes per step"
            >
              {PLAY_SPEEDS.map((s) => (
                <ToggleGroupItem key={s} value={String(s)} className="px-2.5" title={`Advance ${s} minute${s > 1 ? "s" : ""} per step`}>
                  {s}x
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <span className="text-xs text-muted-foreground">{speed} min/step</span>
            <span className="w-14 font-mono text-lg font-semibold tabular-nums">{draftAt}</span>
            <input
              type="range"
              className="min-w-40 flex-1 accent-(--chart-1)"
              min={toMin(session.first)}
              max={toMin(session.last)}
              step={1}
              value={toMin(draftAt)}
              onChange={(e) => {
                setPlaying(false);
                setAtTouched(true);
                setDraftAt(toHhmm(Number(e.target.value)));
              }}
              onPointerUp={() => {
                setAtTouched(true);
                setAt(draftAt);
              }}
              onKeyUp={() => {
                setAtTouched(true);
                setAt(draftAt);
              }}
            />
            <span className="text-xs text-muted-foreground tabular-nums">
              {session.first} – {session.last}
            </span>
          </CardContent>
        </Card>
      )}
      <ErrorNote error={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8">
        <Kpi loading={isLoading} label="Spot" value={num(data?.spot)} sub={data?.at ? `at ${data.at}` : "live"} />
        <Kpi
          loading={isLoading}
          label="P&L (T+0)"
          value={inr(p ? p.pnlNow : (data?.realized ?? 0))}
          valueClassName={pnlClass(p ? p.pnlNow : data?.realized)}
          sub={`booked ${inr(data?.realized)} · open ${inr(openMtm)}`}
        />
        <Kpi loading={isLoading} label="Max profit (range)" value={inrCompact(p?.maxProfit)} valueClassName="text-emerald-500" sub="at expiry" />
        <Kpi loading={isLoading} label="Max loss (range)" value={inrCompact(p?.maxLoss)} valueClassName="text-rose-500" sub="at expiry" />
        <Kpi
          loading={isLoading}
          label="Breakevens"
          value={<span className="text-base">{p?.breakevens.length ? p.breakevens.map((b) => Math.round(b)).join(" · ") : "—"}</span>}
          sub={p && data?.spot ? p.breakevens.map((b) => pct(((b - data.spot!) / data.spot!) * 100, 2)).join(" · ") : undefined}
        />
        <Kpi loading={isLoading} label="Delta" value={inr(p?.greeks.delta)} sub="₹ per 1 pt move" valueClassName={pnlClass(p?.greeks.delta)} />
        <Kpi loading={isLoading} label={theta.label} value={inrCompact(theta.value)} sub={theta.sub} valueClassName={pnlClass(theta.value)} />
        <Kpi loading={isLoading} label="Vega" value={inr(p?.greeks.vega)} sub="₹ per 1% IV" valueClassName={pnlClass(p?.greeks.vega)} />
      </div>

      <Card className="mt-4">
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle>Payoff curve</CardTitle>
            <CardDescription>
              {chartView === "map"
                ? "Today's candles, the payoff (P&L left to right) and open interest on one price axis. Hover for values; lines mark the key levels."
                : p && !(data?.legs.length)
                  ? "All legs closed — flat line is booked P&L. Switch to Replay and scrub earlier to see the open-book curve."
                  : "Expiry vs T+0 payoff. Crosshair for values, scroll/drag to zoom, slider to brush the spot range. Spot and breakevens marked."}
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(data?.perBroker ?? []).map((b) => (
              <Badge key={b.brokerId} variant="outline" className="gap-1.5">
                <span className="size-2 rounded-full" style={{ background: colorOf.get(b.brokerId) }} />
                {b.alias}
                <span className={cn("tabular-nums", pnlClass(b.mtm))}>{inr(b.mtm)}</span>
                <span className="text-muted-foreground">{b.openLegs} legs</span>
              </Badge>
            ))}
          </div>
          <div className="flex w-full flex-wrap items-center gap-2">
            {session && (
              <>
                <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={togglePlay} disabled={!session} aria-label={playing ? "Pause replay" : "Play day from open"}>
                  {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                  {playing ? "Pause" : "Play day"}
                </Button>
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  spacing={0}
                  value={String(speed)}
                  onValueChange={(v) => v && setSpeed(Number(v) as PlaySpeed)}
                  aria-label="Replay speed in session minutes per step"
                >
                  {PLAY_SPEEDS.map((s) => (
                    <ToggleGroupItem key={s} value={String(s)} className="px-2.5" title={`Advance ${s} minute${s > 1 ? "s" : ""} per step`}>
                      {s}x
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </>
            )}
            <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={chartView} onValueChange={(v) => v && setChartView(v as "map" | "classic")}>
              <ToggleGroupItem value="map" className="px-3">
                Market map
              </ToggleGroupItem>
              <ToggleGroupItem value="classic" className="px-3">
                Classic
              </ToggleGroupItem>
            </ToggleGroup>
            {chartView === "map" && (
              <>
                <ToggleGroup type="multiple" variant="outline" size="sm" spacing={0} value={levelGroups} onValueChange={(v) => setLevelGroups(v as LevelGroup[])}>
                  {LEVEL_GROUPS.map((g) => (
                    <ToggleGroupItem key={g.id} value={g.id} className="px-3">
                      {g.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={oiMode} onValueChange={(v) => v && setOiMode(v as OiMode)}>
                  <ToggleGroupItem value="oi" className="px-3">
                    OI
                  </ToggleGroupItem>
                  <ToggleGroupItem value="chg" className="px-3">
                    OI change
                  </ToggleGroupItem>
                </ToggleGroup>
                {map.data?.notes.map((n) => (
                  <span key={n} className="text-xs text-amber-500">
                    {n}
                  </span>
                ))}
              </>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {p && data?.spot && chartView === "map" ? (
            <MarketMapChart payoff={data} map={map.data} groups={levelGroups} oiMode={oiMode} />
          ) : p && data?.spot ? (
            <PayoffChart data={data} />
          ) : isLoading ? (
            <Skeleton className="h-96 w-full" />
          ) : (
            <div className="flex h-96 flex-col items-center justify-center gap-1 text-sm text-muted-foreground">
              <span>No trades {data?.at ? `at ${data.at}` : "today"} for this underlying.</span>
              {mode === "live" && data?.sessionRange && <span>Press “Play day” or switch to “Replay today” to scrub through today&apos;s session.</span>}
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle>Open legs</CardTitle>
          <CardDescription>{data?.legs.length ?? 0} legs across the selected accounts</CardDescription>
        </CardHeader>
        <CardContent>
          <LegsTable data={data} colorOf={colorOf} />
        </CardContent>
      </Card>
    </>
  );
}

/**
 * Per-day theta overstates decay when expiry is hours away, so inside the last day show
 * what's left to collect instead: expiry value minus T+0 value at the current spot.
 */
export function thetaView(data: PayoffResponse | undefined): { label: string; value: number | null; sub: string } {
  const p = data?.payoff;
  const spot = data?.spot;
  if (!p || !spot) return { label: "Theta", value: null, sub: "₹ per day" };
  const nowMs = data.at ? Date.parse(`${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })}T${data.at}:00+05:30`) : Date.now();
  const hoursLeft = (p.targetExpiryMs - nowMs) / 3_600_000;
  if (hoursLeft >= 24) return { label: "Theta", value: p.greeks.theta, sub: "₹ per day" };
  const atSpot = p.points.reduce((a, b) => (Math.abs(b.spot - spot) < Math.abs(a.spot - spot) ? b : a));
  return { label: "Decay to expiry", value: atSpot.expiry - atSpot.now, sub: `${hoursLeft.toFixed(1)}h left · spot unchanged` };
}

function LegsTable({ data, colorOf }: { data: PayoffResponse | undefined; colorOf: Map<string, string> }) {
  const legs = useMemo(
    () => [...(data?.legs ?? [])].sort((a, b) => a.expiryMs - b.expiryMs || a.strike - b.strike || a.kind.localeCompare(b.kind)),
    [data?.legs],
  );
  if (!legs.length) return <p className="py-6 text-center text-sm text-muted-foreground">No open legs</p>;
  return (
    <div className="max-h-[480px] overflow-auto">
      <Table>
        <TableHeader className="sticky top-0 bg-card">
          <TableRow>
            <TableHead>Broker</TableHead>
            <TableHead>Strategy</TableHead>
            <TableHead>Symbol</TableHead>
            <TableHead>Side</TableHead>
            <TableHead className="text-right">Qty</TableHead>
            <TableHead className="text-right">Entry</TableHead>
            <TableHead className="text-right">LTP</TableHead>
            <TableHead className="text-right">IV</TableHead>
            <TableHead className="text-right">MTM</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {legs.map((l) => (
            <TableRow key={l.id}>
              <TableCell>
                <span className="flex items-center gap-1.5">
                  <span className="size-2 rounded-full" style={{ background: colorOf.get(l.brokerId) }} />
                  {l.brokerAlias}
                </span>
              </TableCell>
              <TableCell className="max-w-64 truncate font-mono text-xs" title={l.strategy}>
                {l.strategy}
              </TableCell>
              <TableCell className="font-mono text-xs">{l.symbol}</TableCell>
              <TableCell>
                <Badge variant="outline" className={l.side === -1 ? "text-rose-400" : "text-emerald-400"}>
                  {l.side === -1 ? "SELL" : "BUY"}
                </Badge>
              </TableCell>
              <TableCell className="text-right tabular-nums">{l.qty}</TableCell>
              <TableCell className="text-right tabular-nums">{num(l.entry)}</TableCell>
              <TableCell className="text-right tabular-nums">{num(l.ltp)}</TableCell>
              <TableCell className="text-right tabular-nums">{l.iv ? pct(l.iv * 100) : "—"}</TableCell>
              <TableCell className={cn("text-right tabular-nums", pnlClass(l.mtm))}>{inr(l.mtm)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
