"use client";

import { CheckCircle2, ExternalLink, KeyRound, Rocket, Search, XCircle } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { ErrorNote, PageHeader } from "@/components/kpi";
import { AutoActivateCard } from "@/components/views/auto-activate-card";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fetcher, send } from "@/lib/fetcher";
import type { ActivationCell, ActivationPreview, ActivationRun } from "@/lib/server/services/portfolio-activation";
import { cn } from "@/lib/utils";

interface ActivationResponse {
  preview: ActivationPreview | null;
  runs: ActivationRun[];
  hedgeStrategiesMissing?: string[];
}

interface AlgoBrokerLoginResult {
  id: string;
  alias: string;
  ok: boolean;
  signedIn: boolean;
  error?: string;
}

/** Matches AlgoTest Broker.Firstock / Broker.FivePaisa (XTS). Xstream needs a separate undertaking. */
function canSignInOnAlgo(brokerType: string): boolean {
  return brokerType === "Firstock" || brokerType === "FivePaisa";
}

const ratioLabel = (r: number) => `${r}x`;

type Session = "morning" | "afternoon" | "all";
const SESSION_SPLIT = "13:00";
const SESSIONS: { value: Session; label: string; title: string }[] = [
  { value: "morning", label: "Morning", title: `Strategies entering before ${SESSION_SPLIT}` },
  { value: "afternoon", label: "Afternoon", title: `Strategies entering at ${SESSION_SPLIT} or later` },
  { value: "all", label: "All", title: "Every strategy in the portfolio" },
];
const inSession = (entry: string, session: Session) =>
  session === "all" || (session === "morning" ? entry < SESSION_SPLIT : entry >= SESSION_SPLIT);

export function ActivateView() {
  const router = useRouter();
  const search = useSearchParams();
  const portfolio = search.get("portfolio") ?? "";
  const [link, setLink] = useState(portfolio);
  const [selected, setSelected] = useState<string[]>([]);
  const [ratios, setRatios] = useState<Record<string, number>>({});
  const [confirming, setConfirming] = useState(false);
  const [activating, setActivating] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [sessionChoice, setSessionChoice] = useState<Session | null>(null);

  const params = new URLSearchParams(portfolio ? { portfolio } : {});
  for (const [id, r] of Object.entries(ratios)) params.set(`ratio.${id}`, String(r));
  const key = `/api/portfolio-activation${params.size ? `?${params}` : ""}`;
  const { data, error, isLoading, mutate } = useSWR<ActivationResponse>(key, fetcher, {
    refreshInterval: portfolio ? 30_000 : 0,
    keepPreviousData: true,
  });
  const preview = data?.preview ?? null;
  const hedgeMissing = data?.hedgeStrategiesMissing ?? [];
  const session: Session = sessionChoice ?? (preview && preview.now >= SESSION_SPLIT ? "afternoon" : "morning");
  const rows = preview?.strategies.filter((s) => inSession(s.entry, session)) ?? [];
  const sessionCount = (s: Session) => preview?.strategies.filter((x) => inSession(x.entry, s)).length ?? 0;

  const chosen = preview?.accounts.filter((a) => selected.includes(a.id)) ?? [];
  const aliasOf = new Map((preview?.accounts ?? []).map((a) => [a.id, a.alias]));
  // A linked account's strategies are split between its brokers; picking only one leaves the other's share out.
  const partnerMissing = chosen.flatMap((a) => a.linkedWith.filter((id) => !chosen.some((c) => c.id === id)).map((id) => ({ a, partner: id })));
  const readyFor = (brokerId: string) => rows.flatMap((s) => s.cells).filter((c) => c.brokerId === brokerId && c.status === "ready");
  const readyCount = chosen.reduce((n, a) => n + readyFor(a.id).length, 0);
  // AlgoTest enters straight away when activated after the entry time.
  const late = preview ? rows.filter((s) => s.entry <= preview.now && chosen.some((a) => s.cells.some((c) => c.brokerId === a.id && c.status === "ready"))) : [];

  function load() {
    const v = link.trim();
    if (!v) return;
    setRatios({});
    router.replace(`/activate?portfolio=${encodeURIComponent(v)}`);
  }

  function toggle(id: string, on: boolean) {
    setSelected((s) => (on ? [...new Set([...s, id])] : s.filter((x) => x !== id)));
  }

  async function activate() {
    if (!preview) return;
    setActivating(true);
    try {
      const { run } = await send<{ run: ActivationRun }>("/api/portfolio-activation", "POST", {
        portfolio: preview.portfolioId,
        brokerIds: chosen.map((a) => a.id),
        strategyIds: session === "all" ? undefined : rows.map((s) => s.strategyId),
        ratios: Object.fromEntries(chosen.map((a) => [a.id, a.ratio])),
      });
      const failed = run.results.filter((r) => !r.ok).length;
      const who = run.accounts.map((a) => a.alias).join(", ");
      if (failed) toast.error(`${failed} of ${run.results.length} strategies failed — auto-activate still on for ${who}`);
      else toast.success(`Activated ${preview.name} on ${who} · auto-activate on for the rest`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setActivating(false);
      setConfirming(false);
      mutate();
    }
  }

  async function signInBrokers() {
    setSigningIn(true);
    try {
      const fromPreview = preview?.accounts.filter((a) => canSignInOnAlgo(a.brokerType)).map((a) => a.id);
      const { results } = await send<{ results: AlgoBrokerLoginResult[] }>("/api/algotest/broker-login", "POST", {
        brokerIds: fromPreview?.length ? fromPreview : undefined,
      });
      const signedIn = results.filter((r) => r.signedIn);
      const already = results.filter((r) => r.ok && !r.signedIn);
      const failed = results.filter((r) => !r.ok);
      if (signedIn.length) toast.success(`Signed in on AlgoTest: ${signedIn.map((r) => r.alias).join(", ")}`);
      else if (already.length && !failed.length) toast.success("Already signed in on AlgoTest");
      if (failed.length) {
        toast.error(failed.map((r) => `${r.alias}: ${r.error ?? "failed"}`).join("; "));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSigningIn(false);
      mutate();
    }
  }

  const signInTargets = preview?.accounts.filter((a) => canSignInOnAlgo(a.brokerType)) ?? [];
  const needSignIn = signInTargets.some((a) => !a.loggedIn);

  return (
    <>
      <PageHeader
        title="Activate portfolio"
        description="Paste a portfolio link, select accounts, Activate. Use Sign in on AlgoTest for the two Firstock accounts and Muthu 5paisa XTS (My Brokers step). Auto-activate stays on for the rest as slots free up."
      />

      <Card className="mb-4">
        <CardContent>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              load();
            }}
          >
            <Input
              placeholder="https://algotest.in/portfolio/edit/6ae3fdc338def7a1319b1579"
              value={link}
              onChange={(e) => setLink(e.target.value)}
            />
            <Button type="submit" disabled={!link.trim()}>
              <Search />
              Load
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card className="mb-4">
        <CardHeader>
          <CardTitle className="text-base">AlgoTest broker login</CardTitle>
          <CardDescription>
            Signs in the Firstock accounts and Muthu 5paisa XTS on AlgoTest&apos;s My Brokers page. Firstock uses the stored password and the
            same authenticator code as Settings. 5paisa XTS is the one-click login. Saranya&apos;s Xstream account is not included.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Button variant="outline" onClick={signInBrokers} disabled={signingIn || activating}>
            <KeyRound />
            {signingIn ? "Signing in…" : "Sign in on AlgoTest"}
          </Button>
          {preview ? (
            <span className="text-sm text-muted-foreground">
              {needSignIn
                ? `Needs login: ${signInTargets
                    .filter((a) => !a.loggedIn)
                    .map((a) => a.alias)
                    .join(", ")}`
                : signInTargets.length
                  ? `Already logged in: ${signInTargets.map((a) => a.alias).join(", ")}`
                  : "Load a portfolio to see which accounts this covers"}
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">Works without a portfolio loaded — signs in every Firstock and 5paisa XTS account.</span>
          )}
        </CardContent>
      </Card>

      <ErrorNote error={error} />

      {portfolio && isLoading && <Skeleton className="h-72 w-full rounded-xl" />}

      {preview && (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2">
                  {preview.name}
                  <a href={preview.url} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground">
                    <ExternalLink className="size-4" />
                  </a>
                </CardTitle>
                <CardDescription className="mt-1">
                  {preview.strategies.length} strategies found on AlgoTest
                  {preview.uncheckedCount > 0 && ` · ${preview.uncheckedCount} unchecked in the portfolio and left out`}
                  {preview.strategies.length > 0 &&
                    ` · ${[...new Set(preview.strategies.map((s) => s.underlying))].join(", ")}`}
                </CardDescription>
              </div>
              {!preview.windowOpen && (
                <Badge variant="outline" className="border-amber-500/40 text-amber-400">
                  AlgoTest accepts activations 08:00-15:40 IST
                </Badge>
              )}
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-wrap gap-2">
                {preview.accounts.map((a) => (
                  <div
                    key={a.id}
                    className={cn(
                      "flex items-center gap-3 rounded-lg border px-3 py-2 text-sm",
                      selected.includes(a.id) && "border-primary/60 bg-primary/5",
                      !a.loggedIn && "border-amber-500/40",
                    )}
                  >
                    <label className="flex cursor-pointer items-center gap-3">
                      <Checkbox
                        checked={selected.includes(a.id)}
                        onCheckedChange={(v) => toggle(a.id, v === true)}
                      />
                      <span className="font-medium">{a.alias}</span>
                      <span className="text-xs text-muted-foreground">{a.brokerType}</span>
                    </label>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      size="sm"
                      spacing={0}
                      value={String(a.ratio)}
                      onValueChange={(v) => v && setRatios((r) => ({ ...r, [a.id]: Number(v) }))}
                      aria-label={`Lot ratio for ${a.alias}`}
                    >
                      {[...new Set([1, 0.7, 0.6, 0.5, 0.25, a.settingsRatio])]
                        .sort((x, y) => y - x)
                        .map((r) => (
                          <ToggleGroupItem key={r} value={String(r)} className="px-2.5 tabular-nums">
                            {ratioLabel(r)}
                          </ToggleGroupItem>
                        ))}
                    </ToggleGroup>
                    <Badge variant="outline" className={a.loggedIn ? "text-emerald-400" : "text-amber-400"}>
                      {a.loggedIn ? "logged in" : canSignInOnAlgo(a.brokerType) ? "use Sign in above" : "log in on AlgoTest"}
                    </Badge>
                    {a.linkedWith.length > 0 && (
                      <Badge variant="outline" className="text-sky-400" title="One account split across brokers: each strategy goes to one of them">
                        linked with {a.linkedWith.map((id) => aliasOf.get(id) ?? id).join(", ")}
                      </Badge>
                    )}
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <span className="text-sm text-muted-foreground">Session</span>
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  spacing={0}
                  value={session}
                  onValueChange={(v) => v && setSessionChoice(v as Session)}
                  aria-label="Session"
                >
                  {SESSIONS.map((s) => (
                    <ToggleGroupItem key={s.value} value={s.value} title={s.title} className="gap-1.5 px-3">
                      {s.label}
                      <span className="text-xs text-muted-foreground tabular-nums">{sessionCount(s.value)}</span>
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <span className="text-xs text-muted-foreground">
                  Morning = entries before {SESSION_SPLIT}, afternoon = {SESSION_SPLIT} onwards. Strategies already active on an account are
                  skipped, so each session can be activated separately.
                </span>
              </div>

              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Entry</TableHead>
                    <TableHead>Strategy</TableHead>
                    <TableHead>DTE</TableHead>
                    <TableHead className="text-right">Portfolio lots</TableHead>
                    {preview.accounts.map((a) => (
                      <TableHead key={a.id} className={cn("text-right", !chosen.some((c) => c.id === a.id) && "opacity-40")}>
                        {a.alias}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((s) => (
                    <TableRow key={s.strategyId}>
                      <TableCell className="font-mono tabular-nums">
                        <span className={cn(late.includes(s) && "text-amber-400")} title={late.includes(s) ? "Entry time has passed - AlgoTest enters immediately" : undefined}>
                          {s.entry}
                        </span>
                        <span className="text-muted-foreground"> - {s.exit}</span>
                      </TableCell>
                      <TableCell className="max-w-80 truncate font-mono text-xs" title={s.name}>
                        <Badge variant="outline" className="mr-2">
                          {s.underlying}
                        </Badge>
                        {s.name}
                      </TableCell>
                      <TableCell className="tabular-nums">{s.dte.length ? s.dte.join(", ") : "any"}</TableCell>
                      <TableCell className="text-right tabular-nums">{s.multiplier}</TableCell>
                      {s.cells.map((c) => (
                        <TableCell
                          key={c.brokerId}
                          className={cn("text-right tabular-nums", !chosen.some((a) => a.id === c.brokerId) && "opacity-40")}
                        >
                          <CellValue cell={c} aliasOf={aliasOf} />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow>
                    <TableCell colSpan={3}>Lots to activate</TableCell>
                    <TableCell className="text-right tabular-nums">{rows.reduce((n, s) => n + s.multiplier, 0)}</TableCell>
                    {preview.accounts.map((a) => (
                      <TableCell
                        key={a.id}
                        className={cn("text-right tabular-nums", !chosen.some((c) => c.id === a.id) && "opacity-40")}
                      >
                        {readyFor(a.id).reduce((n, c) => n + c.lots, 0)}
                      </TableCell>
                    ))}
                  </TableRow>
                </TableFooter>
              </Table>

              <div className="flex flex-wrap items-center gap-3">
                <Button onClick={() => setConfirming(true)} disabled={!preview.windowOpen || !readyCount || activating || hedgeMissing.length > 0}>
                  <Rocket />
                  {activating
                    ? "Activating…"
                    : `Activate ${session === "all" ? "all" : session} on ${chosen.length} account${chosen.length === 1 ? "" : "s"}`}
                </Button>
                {hedgeMissing.length > 0 && (
                  <p className="w-full text-sm text-rose-400">
                    Strategies will not be activated until these hedge strategies are saved in AlgoTest: {hedgeMissing.join(", ")}
                  </p>
                )}
                <span className="text-sm text-muted-foreground">
                  {chosen.length
                    ? `${readyCount} strategy activation${readyCount === 1 ? "" : "s"} = ${readyCount} AlgoTest credit${readyCount === 1 ? "" : "s"} (hedge batches use more)`
                    : "Select the accounts to activate on"}
                </span>
                {late.length > 0 && (
                  <span className="text-sm text-amber-400">
                    {late.length} strateg{late.length === 1 ? "y's" : "ies'"} entry time has passed - they enter immediately
                  </span>
                )}
                {partnerMissing.map(({ a, partner }) => (
                  <span key={`${a.id}|${partner}`} className="text-sm text-amber-400">
                    {a.alias} is linked with {aliasOf.get(partner) ?? partner}, which isn&apos;t selected - its share of the strategies
                    won&apos;t be activated
                  </span>
                ))}
              </div>
            </CardContent>
          </Card>

          <AutoActivateCard
            portfolioId={preview.portfolioId}
            portfolioName={preview.name}
            accounts={chosen.map((a) => ({ id: a.id, alias: a.alias, ratio: a.ratio }))}
          />

          <AlertDialog open={confirming} onOpenChange={(o) => !activating && setConfirming(o)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Activate {preview.name}
                  {session !== "all" && ` - ${session} session`} for real?
                </AlertDialogTitle>
                <AlertDialogDescription asChild>
                  <div className="flex flex-col gap-2">
                    <span>
                      These go live in AlgoTest and will place orders at each strategy&apos;s entry time ({readyCount} credit
                      {readyCount === 1 ? "" : "s"}):
                    </span>
                    <ul className="list-disc pl-5">
                      {chosen.map((a) => {
                        const cells = readyFor(a.id);
                        return (
                          <li key={a.id}>
                            <span className="font-medium text-foreground">{a.alias}</span>: {cells.length} strategies,{" "}
                            {cells.reduce((n, c) => n + c.lots, 0)} lots ({ratioLabel(a.ratio)})
                          </li>
                        );
                      })}
                    </ul>
                    {late.length > 0 && (
                      <span className="text-amber-400">
                        {late.length} of them are past their entry time and will enter immediately.
                      </span>
                    )}
                    {chosen.some((a) => !a.loggedIn) && (
                      <span>
                        {chosen
                          .filter((a) => !a.loggedIn)
                          .map((a) => a.alias)
                          .join(", ")}{" "}
                        {chosen.filter((a) => !a.loggedIn).length === 1 ? "is" : "are"} signed in on AlgoTest before the strategies
                        start.
                      </span>
                    )}
                    <span>
                      Auto-activate turns on automatically for {chosen.map((a) => a.alias).join(", ")} on this portfolio. Other
                      portfolios already queued on other accounts stay as they are.
                    </span>
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={activating}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  disabled={activating}
                  onClick={(e) => {
                    e.preventDefault();
                    activate();
                  }}
                >
                  <Rocket />
                  {activating ? "Activating…" : "Activate"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}

      {!!data?.runs.length && <RecentRuns runs={data.runs} />}
    </>
  );
}

function CellValue({ cell, aliasOf }: { cell: ActivationCell; aliasOf: Map<string, string> }) {
  if (cell.status === "linked") {
    const partner = aliasOf.get(cell.partnerId ?? "") ?? "linked account";
    return (
      <span className="text-xs text-muted-foreground" title={`Linked account: this strategy goes to ${partner}`}>
        → {partner.split(/\s|-/)[0]}
      </span>
    );
  }
  if (cell.status === "already-active") return <span className="text-xs text-sky-400">already active</span>;
  if (cell.status === "zero-lots") return <span className="text-xs text-amber-400">0 lots</span>;
  return <>{cell.lots}</>;
}

function RecentRuns({ runs }: { runs: ActivationRun[] }) {
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle>Recent activations</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {runs.slice(0, 10).map((run) => {
          const alias = new Map(run.accounts.map((a) => [a.id, a.alias]));
          const failed = run.results.filter((r) => !r.ok);
          const sent = run.results.filter((r) => r.ok && Object.keys(r.brokers).length).length;
          return (
            <div key={run.at} className="rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2">
                {failed.length ? <XCircle className="size-4 text-rose-400" /> : <CheckCircle2 className="size-4 text-emerald-400" />}
                <span className="tabular-nums text-muted-foreground">
                  {new Date(run.at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}
                </span>
                <span className="font-medium">{run.portfolioName}</span>
                {run.accounts.map((a) => (
                  <Badge key={a.id} variant="secondary">
                    {a.alias} · {ratioLabel(a.ratio)}
                  </Badge>
                ))}
                <span className="text-muted-foreground">
                  {sent} activated{failed.length ? `, ${failed.length} failed` : ""}
                </span>
              </div>
              {failed.map((r) => (
                <p key={r.strategyId} className="mt-2 break-words text-xs text-rose-400">
                  <span className="font-mono">{r.name}</span> (
                  {Object.keys(r.brokers)
                    .map((id) => alias.get(id) ?? id)
                    .join(", ")}
                  ): {r.error}
                </p>
              ))}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
