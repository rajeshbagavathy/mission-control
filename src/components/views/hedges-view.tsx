"use client";

import { CheckCircle2, CircleOff, FlaskConical, ShieldAlert, Zap } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { ErrorNote, PageHeader } from "@/components/kpi";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fetcher, send } from "@/lib/fetcher";
import { clock, inr, inrCompact } from "@/lib/format";
import type { EarlyCloseDecision, EarlyClosePlan } from "@/lib/server/services/early-close";
import type {
  CapacityLogEntry,
  HedgeAccountView,
  HedgeBatch,
  HedgeMode,
  HedgeStrategyCheck,
  Measurement,
} from "@/lib/server/services/hedge-planner";
import { cn } from "@/lib/utils";

interface HedgesResponse {
  mode: HedgeMode;
  date: string;
  buffer: number;
  leadMinutes: number;
  accounts: HedgeAccountView[];
  strategies: HedgeStrategyCheck[];
  autoEarlyClose: boolean;
}

const shortName = (name: string) => name.replace(/_cas\d{8}/, "");

const MODE_NOTE: Record<HedgeMode, { icon: typeof Zap; className: string; title: string; text: string }> = {
  live: {
    icon: Zap,
    className: "border-emerald-500/30 bg-emerald-500/10",
    title: "Live.",
    text: "When an entry is short: place the next planned batch (max 3 buy strategies per account, lot limit split across those; global hedge credits ≤ reserve). Stop when the entry fits — no spare-cover drain.",
  },
  "dry-run": {
    icon: FlaskConical,
    className: "border-sky-500/30 bg-sky-500/10",
    title: "Dry run.",
    text: "Margin is measured and every decision is logged below, but nothing is activated in AlgoTest. A dry run can't see what a hedge frees, so it plans at most one batch per entry and later batch times are approximate.",
  },
  off: {
    icon: CircleOff,
    className: "border-muted bg-muted/30",
    title: "Off.",
    text: "Unhedged margin is still measured for the forecast, but no batches are planned.",
  },
};

export function HedgesView() {
  const { data, error, isLoading, mutate } = useSWR<HedgesResponse>("/api/hedges", fetcher, { refreshInterval: 20_000, keepPreviousData: true });
  const [saving, setSaving] = useState(false);

  async function setMode(mode: HedgeMode) {
    if (mode === "live" && !window.confirm("Go live? The app will activate hedge buy strategies in AlgoTest (real orders, uses credits).")) return;
    setSaving(true);
    try {
      await send("/api/settings", "PUT", { hedgeMode: mode });
      toast.success(`Hedge planner: ${mode}`);
      await mutate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function setAutoClose(on: boolean) {
    if (on && !window.confirm("Close automatically? 2 minutes before an entry that won't fit, the suggested strategies are squared off in AlgoTest (real orders).")) return;
    setSaving(true);
    try {
      await send("/api/settings", "PUT", { autoEarlyClose: on });
      toast.success(`Auto early close ${on ? "on" : "off"}`);
      await mutate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const note = data ? MODE_NOTE[data.mode] : null;
  const missing = data?.strategies.filter((s) => !s.found || s.configSaved === false) ?? [];
  return (
    <>
      <PageHeader
        title="Hedges"
        description={`Far-OTM CE+PE buys activated up to ${data?.leadMinutes ?? 10} minutes before an entry that won't fit in free margin; when hedges can't cover it, open strategies that exit within 15 minutes, or that have captured 60% of premium on a non-expiry day (80% on expiry), are picked and, with auto close on, squared off 2 minutes before the entry.`}
      >
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          Auto close
          <Switch checked={!!data?.autoEarlyClose} disabled={!data || saving} onCheckedChange={setAutoClose} aria-label="Auto early close" />
        </label>
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          value={data?.mode ?? ""}
          disabled={!data || saving}
          onValueChange={(v) => v && setMode(v as HedgeMode)}
        >
          <ToggleGroupItem value="off" className="px-3">
            Off
          </ToggleGroupItem>
          <ToggleGroupItem value="dry-run" className="px-3">
            Dry run
          </ToggleGroupItem>
          <ToggleGroupItem value="live" className="px-3">
            Live
          </ToggleGroupItem>
        </ToggleGroup>
      </PageHeader>

      {note && (
        <div className={cn("mb-4 flex items-start gap-3 rounded-lg border px-4 py-3 text-sm", note.className)}>
          <note.icon className="mt-0.5 size-4 shrink-0" />
          <div>
            <span className="font-medium">{note.title}</span> {note.text}
            {missing.some((s) => !s.found) && (
              <div className="mt-1 text-rose-300">
                Not found in AlgoTest: {missing.filter((s) => !s.found).map((s) => s.name).join(", ")}
              </div>
            )}
            {missing.some((s) => s.found) && (
              <div className="mt-1 text-amber-300">
                Edit Execution not saved yet for {missing.filter((s) => s.found).map((s) => s.name).join(", ")} - on first use the app saves
                the same order settings as portfolio activation (limit, 10% buffer, market after 10s).
              </div>
            )}
          </div>
        </div>
      )}
      <ErrorNote error={error} />

      {isLoading || !data ? (
        <div className="grid gap-4 xl:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-96 rounded-xl" />
          ))}
        </div>
      ) : (
        <div className="grid items-start gap-4 xl:grid-cols-3">
          {data.accounts.map((a) => (
            <AccountPlan key={a.brokerId} account={a} buffer={data.buffer} autoClose={data.mode === "live" && data.autoEarlyClose} />
          ))}
        </div>
      )}
      {data && <EarlyCloseDecisions accounts={data.accounts} autoClose={data.mode === "live" && data.autoEarlyClose} />}
    </>
  );
}

function MeasurementLine({ label, m }: { label: string; m: Measurement | null }) {
  return (
    <div className="flex items-baseline justify-between gap-2 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right tabular-nums">
        {m?.perLot ? (
          <span
            title={
              m.method === "used" || m.method === "calculator"
                ? `${m.method === "used" ? "Broker" : "AlgoTest calculator"} used margin ${inr(m.used)} at ${clock(m.afterAt)} over ${m.lots} open sell lots (entries ${m.entry})`
                : m.method === "since-open"
                  ? `Free ${inr(m.freeBefore)} at ${clock(m.beforeAt)} (before the first entry) → ${inr(m.freeAfter)} at ${clock(m.afterAt)}` +
                    `${m.realized ? `, ${inr(m.realized)} booked P&L added back` : ""}, over ${m.lots} open sell lots (entries ${m.entry})`
                  : `Free ${inr(m.freeBefore)} → ${inr(m.freeAfter)} across the ${m.entry} entry`
            }
          >
            {inr(m.perLot)}
            <span className="ml-1 text-xs text-muted-foreground">
              ({m.lots}{" "}
              {m.method === "used" ? "open lots, used margin" : m.method === "calculator" ? "open lots, calculator" : m.method === "since-open" ? "open lots since open" : `lots at ${m.entry}`})
            </span>
          </span>
        ) : m ? (
          <span className="text-xs text-muted-foreground">measuring the {m.entry} entry…</span>
        ) : (
          <span className="text-xs text-muted-foreground">not measured yet</span>
        )}
      </span>
    </div>
  );
}

function HedgedLine({ account: a }: { account: HedgeAccountView }) {
  const est = a.hedgedEstimate;
  const m = a.hedged?.perLot ? a.hedged : a.hedged?.previous;
  const [value, source, title] = m?.perLot
    ? [m.perLot, `measured, ${m.lots} lots at ${m.entry}`, undefined]
    : a.hedgedFromBatch
      ? [a.hedgedFromBatch.perLot, `from what batch ${a.hedgedFromBatch.batch} freed`, `Across ${a.hedgedFromBatch.pairedLots} open sell lots`]
      : est?.perLot
        ? [est.perLot, "estimate", `AlgoTest margin calculator, sells alone vs with CE ${est.ce} / PE ${est.pe} bought (${est.basis}). Replaced by the measured figure once a live hedge fills.`]
        : [null, est?.error ? `estimate failed: ${est.error}` : a.unhedged?.perLot ? "estimating…" : "after the unhedged figure", undefined];
  const unhedged = a.unhedged?.perLot;
  return (
    <div className="flex items-baseline justify-between gap-2 text-sm" title={title}>
      <span className="text-muted-foreground">Hedged margin / lot</span>
      <span className="text-right tabular-nums">
        {value !== null ? (
          <>
            {source === "estimate" && "≈ "}
            {inr(value)}
            <span className="ml-1 text-xs text-muted-foreground">
              ({source}
              {unhedged ? `, ${Math.round((1 - value / unhedged) * 100)}% less` : ""})
            </span>
          </>
        ) : (
          <span className="text-xs text-muted-foreground">{source}</span>
        )}
      </span>
    </div>
  );
}

function batchState(p: HedgeBatch) {
  if (p.mode === "dry-run") return { label: "would place", className: "text-sky-400" };
  if (p.ok === null) return { label: "filling", className: "text-amber-400" };
  return p.ok ? { label: "placed", className: "text-emerald-400" } : { label: "failed", className: "text-rose-400" };
}

function closeStatus(plan: EarlyClosePlan, auto: boolean) {
  if (!plan.closedAt) return { label: auto ? "closes automatically 2 min before" : "suggestion only", className: "text-muted-foreground" };
  if (plan.closeError) return { label: `close failed ${clock(plan.closedAt)}`, className: "text-rose-400" };
  if (plan.closed?.length) return { label: `closed ${clock(plan.closedAt)}`, className: "text-emerald-400" };
  return { label: `nothing to close ${clock(plan.closedAt)}`, className: "text-muted-foreground" };
}

function EarlyCloseBox({ plan, auto }: { plan: EarlyClosePlan; auto: boolean }) {
  const status = closeStatus(plan, auto);
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-sky-500/30 bg-sky-500/5 px-3 py-2 text-sm">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">Early close for the {plan.entry} entry</span>
        <span className="text-xs">
          <span className={status.className}>{status.label}</span>
          <span className="text-muted-foreground"> · {inrCompact(plan.shortfall)} short</span>
        </span>
      </div>
      {plan.candidates.map((c) => {
        const pick = plan.picked.includes(c.executionId);
        return (
          <div key={c.executionId} className={cn("flex items-baseline justify-between gap-2", !pick && "text-muted-foreground")}>
            <span className="truncate" title={c.name}>
              {pick ? (plan.closed?.includes(c.executionId) ? "Closed " : "Close ") : ""}
              {shortName(c.name)} × {c.lots}
            </span>
            <span className="shrink-0 text-xs tabular-nums">
              {c.why ?? (c.reason === "near-exit" ? `exits ${c.exit} anyway` : `${Math.round((c.captured ?? 0) * 100)}% captured`)} · {inrCompact(c.remaining)} left · frees{" "}
              {inrCompact(c.frees)}
            </span>
          </div>
        );
      })}
      <span className="text-xs text-muted-foreground">{plan.note}</span>
      {plan.closeError && <span className="text-xs text-rose-400">{plan.closeError}</span>}
    </div>
  );
}

const DECISION: Record<EarlyCloseDecision["action"] | "upcoming", { label: string; className: string }> = {
  upcoming: { label: "planned", className: "text-sky-400" },
  suggested: { label: "suggested", className: "text-sky-400" },
  "no-candidates": { label: "no candidates", className: "text-muted-foreground" },
  closed: { label: "closed", className: "text-emerald-400" },
  failed: { label: "close failed", className: "text-rose-400" },
  "nothing-closed": { label: "nothing to close", className: "text-muted-foreground" },
};

function EarlyCloseDecisions({ accounts, autoClose }: { accounts: HedgeAccountView[]; autoClose: boolean }) {
  const rows = accounts.flatMap((a) => {
    const logged = (a.earlyCloseLog ?? []).map((d) => ({ ...d, kind: d.action as keyof typeof DECISION, alias: a.alias }));
    const p = a.earlyClosePreview;
    if (!p) return logged;
    const logForEntry = logged.filter((d) => d.entry === p.entry);
    const previewPicked = p.candidates.filter((c) => p.picked.includes(c.executionId));
    // A locked "no-candidates" log hides later-qualifying strategies; surface the live preview instead.
    const onlyEmpty = logForEntry.length > 0 && logForEntry.every((d) => d.kind === "no-candidates" || d.kind === "nothing-closed");
    if (logForEntry.length && !(onlyEmpty && previewPicked.length)) return logged;
    const strategies = previewPicked.map((c) => ({
      name: c.name,
      lots: c.lots,
      reason: c.why ?? (c.reason === "near-exit" ? `exits at ${c.exit} anyway` : `${Math.round((c.captured ?? 0) * 100)}% captured`),
    }));
    return [
      ...logged.filter((d) => d.entry !== p.entry),
      { at: null, entry: p.entry, kind: "upcoming" as const, alias: a.alias, shortfall: p.shortfall, frees: p.frees, strategies, note: p.note, error: null },
    ];
  });
  rows.sort((x, y) => (x.at === null ? -1 : y.at === null ? 1 : y.at.localeCompare(x.at)));

  return (
    <Card size="sm" className="mt-4">
      <CardHeader>
        <CardTitle>Early close decisions</CardTitle>
        <CardDescription>
          Every account, today, newest first. Each row says why a strategy qualified: near exit, or premium captured against the day's 60% non-expiry / 80% expiry bar. Suggestions are logged up to 10 minutes before a short entry;{" "}
          {autoClose ? "the close itself happens 2 minutes before it, re-planned at the prices then." : "auto close is off, so nothing is squared off."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No early-close decisions today.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Account</TableHead>
                <TableHead>For entry</TableHead>
                <TableHead>Decision</TableHead>
                <TableHead>Strategies</TableHead>
                <TableHead className="text-right">Short</TableHead>
                <TableHead className="text-right">Frees</TableHead>
                <TableHead>Note</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => {
                const d = r.kind === "upcoming" && !r.strategies.length ? { label: "none qualify yet", className: "text-muted-foreground" } : DECISION[r.kind];
                return (
                  <TableRow key={`${r.alias}-${r.entry}-${r.kind}-${r.at}`}>
                    <TableCell className="tabular-nums">{r.at ? clock(r.at) : <span className="text-muted-foreground">next</span>}</TableCell>
                    <TableCell>{r.alias}</TableCell>
                    <TableCell className="tabular-nums">{r.entry}</TableCell>
                    <TableCell className={cn("text-xs font-medium", d.className)}>{d.label}</TableCell>
                    <TableCell className="text-xs">
                      {r.strategies.length
                        ? r.strategies.map((s) => (
                            <div key={s.name}>
                              {shortName(s.name)} × {s.lots} <span className="text-muted-foreground">({s.reason})</span>
                            </div>
                          ))
                        : "—"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{inrCompact(r.shortfall)}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.frees ? inrCompact(r.frees) : "—"}</TableCell>
                    <TableCell className="max-w-80 whitespace-normal text-xs text-muted-foreground">
                      {r.note}
                      {r.error && <div className="text-rose-400">{r.error}</div>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function AccountPlan({ account: a, buffer, autoClose }: { account: HedgeAccountView; buffer: number; autoClose: boolean }) {
  const cap = a.limit ?? a.batches.reduce((s, x) => s + x, 0);
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="flex items-center justify-between gap-2">
          <span>
            {a.alias}
            {a.ticker && <span className="ml-2 text-sm font-normal text-muted-foreground">{a.ticker}</span>}
            {a.mixedIndex && <span className="ml-2 text-sm font-normal text-amber-400">mixed indexes</span>}
          </span>
          <span className="text-sm font-normal text-muted-foreground tabular-nums">
            {a.hedgeLotsUsed} / {cap} hedge lots
          </span>
        </CardTitle>
        <CardDescription>
          {a.brokerType} · batches {a.batches.join(" + ") || "none left"} · max 3 strategies · limit set in Settings
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {a.stopped && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-300">
            <ShieldAlert className="mt-0.5 size-4 shrink-0" />
            {a.stopped}
          </div>
        )}
        <div className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2 text-sm">
            <span className="text-muted-foreground">Free margin now</span>
            <span className="tabular-nums">
              {a.free === null ? "unavailable" : inr(a.free)}
              {a.freeSource === "algotest" && <span className="ml-1 text-xs text-muted-foreground">(via AlgoTest)</span>}
            </span>
          </div>
          <MeasurementLine label="Unhedged margin / lot" m={a.unhedged} />
          <HedgedLine account={a} />
          <div className="flex items-baseline justify-between gap-2 text-sm">
            <span className="text-muted-foreground">Open sell lots · spare hedge lots</span>
            <span className="tabular-nums">
              {a.openLots} · {a.spareCover}
            </span>
          </div>
        </div>

        {a.placed.length > 0 && (
          <div className="flex flex-col gap-1.5 rounded-md border px-3 py-2 text-sm">
            {a.placed.map((p) => {
              const s = batchState(p);
              return (
                <div key={`${p.mode}-${p.index}-${p.at}`} className="flex flex-col">
                  <div className="flex items-baseline justify-between gap-2">
                    <span>
                      <span className="tabular-nums text-muted-foreground">{clock(p.at)}</span> {p.strategy} × {p.lots}
                    </span>
                    <span className={cn("text-xs", s.className)}>{s.label}</span>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    for {p.forEntry} ({inrCompact(p.needed)} needed, {inrCompact(p.freeBefore)} free)
                    {p.freed !== null && ` · freed ${inrCompact(p.freed)}`}
                    {p.error && <span className="text-rose-400"> · {p.error}</span>}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {a.forecast.length > 0 ? (
          <Table title="Margin comes back at each strategy's scheduled exit; early stop-loss or target exits free it sooner.">

            <TableHeader>
              <TableRow>
                <TableHead>Entry</TableHead>
                <TableHead className="text-right">Lots</TableHead>
                <TableHead className="text-right">Needs</TableHead>
                <TableHead className="text-right">Free after</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {a.forecast.map((r) => (
                <TableRow key={r.entry} title={r.strategies.map(shortName).join("\n")}>
                  <TableCell className="tabular-nums">{r.entry}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {r.lots}
                    {r.strategies.length > 1 && <span className="ml-1 text-xs text-muted-foreground">({r.strategies.length})</span>}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{inrCompact(r.needed)}</TableCell>
                  <TableCell className={cn("text-right tabular-nums", r.freeAfter < 0 && "text-rose-400")}>{inrCompact(r.freeAfter)}</TableCell>
                  <TableCell className="text-right">
                    {r.fits ? (
                      <CheckCircle2 className="ml-auto size-4 text-emerald-500" />
                    ) : (
                      <span className="text-xs text-amber-400">{r.entry === a.firstShortfall ? "hedge first" : "short"}</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="text-sm text-muted-foreground">
            {a.unhedged?.perLot ? "No entries left today." : `Forecast starts once the first entry has been measured (${Math.round(buffer * 100)}% of free margin is used).`}
          </p>
        )}

        {a.earlyClose?.closedAt && <EarlyCloseBox plan={a.earlyClose} auto={autoClose} />}
        {a.earlyClosePreview && a.earlyClosePreview.entry !== a.earlyClose?.entry && <EarlyCloseBox plan={a.earlyClosePreview} auto={autoClose} />}

        {(a.capacityLog?.length || a.capacityPlan) && <CapacityJournal log={a.capacityLog ?? []} plan={a.capacityPlan ?? null} />}

        {a.events.length > 0 && (
          <div className="flex max-h-40 flex-col gap-1 overflow-y-auto border-t pt-2 text-xs text-muted-foreground">
            {a.events.map((e) => (
              <div key={`${e.at}-${e.text}`}>
                <span className="tabular-nums">{clock(e.at)}</span> {e.text}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CapacityJournal({
  log,
  plan,
}: {
  log: CapacityLogEntry[];
  plan: HedgeAccountView["capacityPlan"];
}) {
  const rows = [...log].reverse();
  return (
    <div className="flex flex-col gap-1.5 border-t pt-2">
      <p className="text-xs font-medium text-muted-foreground">Capacity ladder</p>
      {plan && (
        <p className="text-xs text-muted-foreground">
          Entry {plan.entry}: {plan.forecastLots} lots · need {inrCompact(plan.needed)} · usable {inrCompact(plan.usable)} ·{" "}
          {plan.fits ? "fits" : "short"} · hedges {plan.hedgeExhausted ? "exhausted" : "open"} · early-close {plan.earlyClose}
          {plan.earlyCloseWhy ? ` · ${plan.earlyCloseWhy}` : ""}
        </p>
      )}
      {rows.length > 0 && (
        <div className="flex max-h-36 flex-col gap-1 overflow-y-auto text-xs text-muted-foreground">
          {rows.map((e) => (
            <div key={`${e.at}-${e.step}-${e.detail}`}>
              <span className="tabular-nums">{clock(e.at)}</span>{" "}
              <span className="text-foreground/80">{e.step}</span> · {e.entry} · {e.detail}
              {e.released != null && (
                <span className={cn("ml-1 tabular-nums", e.released >= 0 ? "text-emerald-400" : "text-rose-400")}>
                  released {inrCompact(e.released)}
                </span>
              )}
              {e.freeBefore != null && e.freeAfter != null && e.released == null && (
                <span className="ml-1 tabular-nums">
                  {inrCompact(e.freeBefore)} → {inrCompact(e.freeAfter)}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
