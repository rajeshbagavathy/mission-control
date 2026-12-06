"use client";

import { Eye, EyeOff, ExternalLink, FileKey2, KeyRound, LogIn, Save, Trash2, Undo2, X } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { ErrorNote, PageHeader } from "@/components/kpi";
import type { StatusResponse } from "@/components/status-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { fetcher, send } from "@/lib/fetcher";
import { inr } from "@/lib/format";
import type { EnvGroup } from "@/app/api/settings/env/route";
import { cn } from "@/lib/utils";

interface SettingsBroker {
  id: string;
  alias: string;
  brokerType: string;
  kind: string | null;
  apiKind: string | null;
  apiKinds: { kind: string; label: string }[];
  fundsSource: "broker-api" | "algotest" | null;
  available: number | null;
  defaultLotRatio: number;
  tradingLotRatio: number;
  hedgeLimit: number;
  defaultHedgeLimit: number;
  hidden?: boolean;
}

interface SettingsResponse {
  settings: {
    allocations: Record<string, number>;
    priceSource: "algotest" | "fyers";
    lotRatios: Record<string, number>;
    hedgeLimits: Record<string, number>;
    linkedAccounts: string[][];
    brokerApiAccounts: Record<string, string>;
    hiddenAccounts: string[];
  };
  brokers: SettingsBroker[];
}

const activeBrokers = (data: SettingsResponse) => data.brokers.filter((b) => !b.hidden);

/** Brokers with more than one AlgoTest account. */
const sharedKinds = (data: SettingsResponse) => {
  const brokers = activeBrokers(data);
  return [...new Set(brokers.map((b) => b.kind).filter((k): k is string => !!k))].filter(
    (k) => brokers.filter((b) => b.kind === k).length > 1,
  );
};

const when = (epochSec: number | null) =>
  epochSec ? new Date(epochSec * 1000).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—";

export function SettingsView() {
  const router = useRouter();
  const search = useSearchParams();
  const { data: status, mutate: mutateStatus } = useSWR<StatusResponse>("/api/status", fetcher, { refreshInterval: 30_000 });
  const { data, error, mutate } = useSWR<SettingsResponse>("/api/settings", fetcher);

  const [loggingIn, setLoggingIn] = useState(false);
  const [pasted, setPasted] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const fyers = search.get("fyers");
    if (!fyers) return;
    if (fyers === "connected") toast.success("Fyers connected");
    else toast.error(`Fyers login failed: ${fyers}`);
    router.replace("/settings");
    mutateStatus();
  }, [search, router, mutateStatus]);

  async function algoLogin() {
    setLoggingIn(true);
    try {
      await send("/api/algotest/login", "POST");
      toast.success("Logged in to AlgoTest");
      mutateStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoggingIn(false);
    }
  }

  async function fyersPaste() {
    setConnecting(true);
    try {
      await send("/api/fyers/token", "POST", { input: pasted.trim() });
      toast.success("Fyers connected");
      setPasted("");
      mutateStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  async function save(patch: Partial<SettingsResponse["settings"]>) {
    setSaving(true);
    try {
      await send("/api/settings", "PUT", patch);
      toast.success("Settings saved");
      mutate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <PageHeader title="Settings" description="Connections and capital allocation">
        <EnvLocalButton />
      </PageHeader>
      <ErrorNote error={error} />

      <div className="grid gap-4 lg:grid-cols-2">
        {data && (
          <AccountsCard
            data={data}
            saving={saving}
            onHide={async (id) => {
              setSaving(true);
              try {
                await send("/api/settings", "PUT", { hideAccount: id });
                toast.success("Account removed from Mission Control");
                mutate();
                mutateStatus();
              } catch (err) {
                toast.error(err instanceof Error ? err.message : String(err));
              } finally {
                setSaving(false);
              }
            }}
            onRestore={async (id) => {
              setSaving(true);
              try {
                await send("/api/settings", "PUT", { restoreAccount: id });
                toast.success("Account restored");
                mutate();
                mutateStatus();
              } catch (err) {
                toast.error(err instanceof Error ? err.message : String(err));
              } finally {
                setSaving(false);
              }
            }}
          />
        )}

        <BrokerApisCard onChange={() => mutateStatus()} />

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              AlgoTest
              <Badge variant="outline" className={status?.algotest.connected ? "text-emerald-400" : "text-amber-400"}>
                {status?.algotest.connected ? "connected" : "not connected"}
              </Badge>
            </CardTitle>
            <CardDescription>
              Uses the same session cookies as the AlgoTest web app. A headless browser logs in with the phone and password in
              <code className="mx-1">.env.local</code>
              whenever the session is within 6 hours of expiry.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Session expires</span>
              <span>{when(status?.algotest.expiresAt ?? null)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Last login</span>
              <span>{status?.algotest.refreshedAt ? new Date(status.algotest.refreshedAt).toLocaleString("en-IN") : "—"}</span>
            </div>
            {!status?.algotest.hasCredentials && (
              <p className="text-amber-400">ALGOTEST_PHONE / ALGOTEST_PASSWORD are missing from .env.local</p>
            )}
            <Button className="self-start" variant="outline" onClick={algoLogin} disabled={loggingIn}>
              <LogIn />
              {loggingIn ? "Logging in (~15s)…" : "Re-login now"}
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              Fyers
              <Badge variant="outline" className={status?.fyers.connected ? "text-emerald-400" : "text-amber-400"}>
                {status?.fyers.connected ? "connected" : status?.fyers.configured ? "not connected" : "not configured"}
              </Badge>
            </CardTitle>
            <CardDescription>
              Optional live quotes and option chain. Tokens expire daily; set FYERS_PIN in .env.local to refresh automatically for 15 days.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Token expires</span>
              <span>
                {when(status?.fyers.expiresAt ?? null)}
                {status?.fyers.canAutoRefresh && <span className="ml-1 text-xs text-muted-foreground">(auto-refresh on)</span>}
              </span>
            </div>
            <Button asChild variant="outline" className="self-start" disabled={!status?.fyers.configured}>
              <a href="/api/fyers/login" target="_blank" rel="noreferrer">
                <ExternalLink />
                Log in with Fyers
              </a>
            </Button>
            <p className="text-xs text-muted-foreground">
              If your Fyers app&apos;s redirect URL isn&apos;t this app&apos;s <code>/api/fyers/callback</code>, copy the full URL you land on after
              login and paste it here.
            </p>
            <div className="flex gap-2">
              <Input placeholder="https://…?auth_code=…  or the auth code" value={pasted} onChange={(e) => setPasted(e.target.value)} />
              <Button onClick={fyersPaste} disabled={connecting || pasted.trim().length < 4}>
                <KeyRound />
                Connect
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Live price source</CardTitle>
            <CardDescription>
              Used for MTM and the live payoff. AlgoTest prices need no login; Fyers falls back to AlgoTest when its token is missing.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ToggleGroup
              type="single"
              variant="outline"
              spacing={0}
              value={data?.settings.priceSource ?? ""}
              onValueChange={(v) => v && save({ priceSource: v as "algotest" | "fyers" })}
              disabled={!data || saving}
            >
              <ToggleGroupItem value="algotest" className="px-4">
                AlgoTest
              </ToggleGroupItem>
              <ToggleGroupItem value="fyers" className="px-4">
                Fyers
              </ToggleGroupItem>
            </ToggleGroup>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Portfolio lot ratio</CardTitle>
            <CardDescription>
              Portfolio activation gives each account the portfolio&apos;s lots times this ratio, rounded up (5 lots at 0.5x is 3, at
              0.25x is 2). Leave blank for the default (1x for the XTS account, 0.5x for the others).
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data && (
              <LotRatioForm
                key={JSON.stringify(data.settings.lotRatios)}
                data={data}
                saving={saving}
                onSave={(lotRatios) => save({ lotRatios })}
              />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Hedge lot limit</CardTitle>
            <CardDescription>
              Most hedge lots per account per day, counting every hedge execution in AlgoTest (including ones placed by hand). Placed
              as 20 lots first, then chunks of up to 15. Leave blank to follow the lot ratio traded today (50 at 1x for the XTS
              account, 30 at 0.5x for the others, so 0.25x is half of that).
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data && (
              <HedgeLimitForm
                key={JSON.stringify(data.settings.hedgeLimits)}
                data={data}
                saving={saving}
                onSave={(hedgeLimits) => save({ hedgeLimits })}
              />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Linked accounts</CardTitle>
            <CardDescription>
              One account split across two brokers (e.g. while moving brokers). Portfolio activation sends each strategy to just one
              of them at full lots, alternating through the day so both carry a similar load - one AlgoTest credit per strategy. They
              share one hedge lot limit, split between them.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data && <LinkedAccountsForm data={data} saving={saving} onSave={(linkedAccounts) => save({ linkedAccounts })} />}
          </CardContent>
        </Card>

        {data && sharedKinds(data).length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle>Broker API account</CardTitle>
              <CardDescription>
                Each set of broker API credentials logs in to one account, so it can only read that account&apos;s funds and
                positions. An account without its own credentials uses AlgoTest&apos;s margin query (free margin only, no positions
                check).
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {sharedKinds(data).flatMap((family) => {
                const accounts = activeBrokers(data).filter((b) => b.kind === family);
                return accounts[0].apiKinds.map(({ kind, label }) => {
                  const owner = accounts.find((b) => b.apiKind === kind)?.id ?? "";
                  return (
                    <div key={kind} className="grid grid-cols-[1fr_16rem] items-center gap-3">
                      <Label className="flex-col items-start gap-0.5">
                        <span>{label} API credentials belong to</span>
                        {!owner && <span className="text-xs font-normal text-amber-400">not set - no account uses these credentials</span>}
                      </Label>
                      <Select
                        value={owner}
                        disabled={saving}
                        onValueChange={(id) => save({ brokerApiAccounts: { ...data.settings.brokerApiAccounts, [kind]: id } })}
                      >
                        <SelectTrigger size="sm">
                          <SelectValue placeholder="Pick the account" />
                        </SelectTrigger>
                        <SelectContent>
                          {accounts.map((b) => (
                            <SelectItem key={b.id} value={b.id}>
                              {b.alias}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  );
                });
              })}
            </CardContent>
          </Card>
        )}

        <Card className="lg:row-span-2">
          <CardHeader>
            <CardTitle>Capital allocation</CardTitle>
            <CardDescription>
              Capital base for utilization per account. Leave blank to derive it from the broker API (free margin + margin in
              use).
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data && (
              <AllocationForm
                key={JSON.stringify(data.settings.allocations)}
                data={data}
                saving={saving}
                onSave={(allocations) => save({ allocations })}
              />
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}

function AccountsCard({
  data,
  saving,
  onHide,
  onRestore,
}: {
  data: SettingsResponse;
  saving: boolean;
  onHide: (id: string) => void;
  onRestore: (id: string) => void;
}) {
  const active = activeBrokers(data);
  const hidden = data.brokers.filter((b) => b.hidden);
  return (
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle>AlgoTest accounts</CardTitle>
        <CardDescription>
          Accounts linked in AlgoTest. Remove hides one from Mission Control only (capital, hedges, activation, retries) — it stays
          on AlgoTest. Restore brings it back.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="grid gap-2 sm:grid-cols-2">
          {active.map((b) => (
            <div key={b.id} className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
              <div className="min-w-0">
                <p className="truncate font-medium">{b.alias}</p>
                <p className="text-xs text-muted-foreground">{b.brokerType}</p>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="shrink-0 text-rose-400"
                disabled={saving}
                onClick={() => {
                  if (
                    window.confirm(
                      `Remove ${b.alias} from Mission Control?\n\nIt will no longer appear in hedges, activation, or capital. You can restore it later from this page.`,
                    )
                  ) {
                    onHide(b.id);
                  }
                }}
              >
                <Trash2 className="size-3.5" />
                Remove
              </Button>
            </div>
          ))}
        </div>
        {hidden.length > 0 && (
          <div className="mt-2 flex flex-col gap-2 border-t pt-3">
            <p className="text-sm font-medium text-muted-foreground">Removed from Mission Control</p>
            {hidden.map((b) => (
              <div key={b.id} className="flex items-center justify-between gap-3 rounded-md border border-dashed px-3 py-2 opacity-80">
                <div className="min-w-0">
                  <p className="truncate font-medium">{b.alias}</p>
                  <p className="text-xs text-muted-foreground">{b.brokerType}</p>
                </div>
                <Button size="sm" variant="outline" disabled={saving} onClick={() => onRestore(b.id)}>
                  <Undo2 className="size-3.5" />
                  Restore
                </Button>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

interface BrokerApiRow {
  kind: string;
  label: string;
  configured: boolean;
  missingEnv: string[];
  connected: boolean;
  loggedInAt: string | null;
  lastError: { at: string; message: string } | null;
  account: { id: string; alias: string } | null;
  funds: { available: number; used: number | null; fetchedAt: string } | null;
  fundsError: string | null;
}

function maskValue(value: string) {
  if (!value) return "(empty)";
  if (value.length <= 4) return "••••";
  return `${"•".repeat(Math.min(12, value.length - 2))}${value.slice(-2)}`;
}

function EnvLocalButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <FileKey2 />
        .env.local
      </Button>
      {open && <EnvLocalPopup onClose={() => setOpen(false)} />}
    </>
  );
}

function EnvLocalPopup({ onClose }: { onClose: () => void }) {
  const { data, error, isLoading } = useSWR<{ exists: boolean; path: string; groups: EnvGroup[] }>(
    "/api/settings/env",
    fetcher,
    { revalidateOnFocus: false },
  );
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border bg-background shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold">.env.local</h2>
            <p className="text-xs text-muted-foreground">Values masked by default — unmask per account group to view.</p>
          </div>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
            <X />
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">
          <ErrorNote error={error} />
          {isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {data && !data.exists && <p className="text-sm text-amber-400">No .env.local file found in the project root.</p>}
          {data?.groups.map((g) => {
            const show = !!revealed[g.id];
            return (
              <div key={g.id} className="mb-3 rounded-lg border p-3 last:mb-0">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">{g.label}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1.5 text-xs"
                    onClick={() => setRevealed((r) => ({ ...r, [g.id]: !r[g.id] }))}
                  >
                    {show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    {show ? "Mask" : "Unmask"}
                  </Button>
                </div>
                <div className="flex flex-col gap-1.5 font-mono text-xs">
                  {g.vars.map((v) => (
                    <div key={v.key} className="flex items-baseline justify-between gap-3">
                      <span className="shrink-0 text-muted-foreground">{v.key}</span>
                      <span className={cn("break-all text-right", !v.set && "text-amber-400", show && "text-foreground")}>
                        {show ? (v.set ? v.value : "(empty)") : maskValue(v.value)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function BrokerApisCard({ onChange }: { onChange: () => void }) {
  const { data, error, mutate } = useSWR<{ brokers: BrokerApiRow[] }>("/api/brokers", fetcher, { refreshInterval: 30_000 });
  const [busy, setBusy] = useState<string | null>(null);

  async function login(kind: string) {
    setBusy(kind);
    try {
      const next = await send<{ brokers: BrokerApiRow[] }>("/api/brokers", "POST", { kind });
      mutate(next, { revalidate: false });
      toast.success("Broker API logged in");
      onChange();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      mutate();
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle>Broker APIs</CardTitle>
        <CardDescription>
          Free margin and positions straight from each broker, using API apps separate from AlgoTest&apos;s. Logins happen
          automatically between 08:00 and 09:00 IST on weekdays (TOTP generated from the secret in
          <code className="mx-1">.env.local</code>); after that, only when you press &quot;Log in now&quot;.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ErrorNote error={error} />
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {(data?.brokers ?? []).map((b) => (
            <div key={b.kind} className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{b.account?.alias ?? b.label}</span>
                <Badge variant="outline" className={b.connected ? "text-emerald-400" : b.configured ? "text-amber-400" : "text-muted-foreground"}>
                  {b.connected ? "connected" : b.configured ? "not logged in" : "not configured"}
                </Badge>
              </div>
              <span className="text-xs text-muted-foreground">{b.label}</span>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Free margin</span>
                <span className="tabular-nums">{b.funds ? inr(b.funds.available) : "—"}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Margin used</span>
                <span className="tabular-nums">{b.funds ? inr(b.funds.used) : "—"}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Logged in</span>
                <span>{b.loggedInAt ? new Date(b.loggedInAt).toLocaleTimeString("en-IN", { timeStyle: "short" }) : "—"}</span>
              </div>
              {!b.configured && (
                <p className="text-xs text-amber-400">
                  Missing in .env.local: <code>{b.missingEnv.join(", ")}</code>
                </p>
              )}
              {(b.lastError || b.fundsError) && <p className="text-xs break-words text-rose-400">{b.fundsError ?? b.lastError?.message}</p>}
              <Button size="sm" variant="outline" className="mt-auto self-start" disabled={!b.configured || busy === b.kind} onClick={() => login(b.kind)}>
                <LogIn />
                {busy === b.kind ? "Logging in…" : "Log in now"}
              </Button>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function AllocationForm({
  data,
  saving,
  onSave,
}: {
  data: SettingsResponse;
  saving: boolean;
  onSave: (allocations: Record<string, number>) => void;
}) {
  const brokers = activeBrokers(data);
  const [alloc, setAlloc] = useState<Record<string, string>>(() =>
    Object.fromEntries(brokers.map((b) => [b.id, data.settings.allocations[b.id]?.toString() ?? ""])),
  );

  function submit() {
    const allocations: Record<string, number> = {};
    for (const [id, raw] of Object.entries(alloc)) {
      const v = Number(raw.replace(/[,\s₹]/g, ""));
      if (raw.trim() && v > 0) allocations[id] = v;
    }
    onSave(allocations);
  }

  return (
    <div className="flex flex-col gap-4">
      {brokers.map((b) => (
        <div key={b.id} className="grid gap-1.5">
          <Label htmlFor={`alloc-${b.id}`}>
            {b.alias} <span className="text-muted-foreground">· {b.brokerType}</span>
          </Label>
          <Input
            id={`alloc-${b.id}`}
            inputMode="numeric"
            placeholder={`auto · free funds ${inr(b.available)}`}
            value={alloc[b.id] ?? ""}
            onChange={(e) => setAlloc((a) => ({ ...a, [b.id]: e.target.value }))}
          />
        </div>
      ))}
      <Button className="self-start" onClick={submit} disabled={saving}>
        <Save />
        Save allocations
      </Button>
    </div>
  );
}

function LotRatioForm({
  data,
  saving,
  onSave,
}: {
  data: SettingsResponse;
  saving: boolean;
  onSave: (lotRatios: Record<string, number>) => void;
}) {
  const brokers = activeBrokers(data);
  const [ratios, setRatios] = useState<Record<string, string>>(() =>
    Object.fromEntries(brokers.map((b) => [b.id, data.settings.lotRatios?.[b.id]?.toString() ?? ""])),
  );

  function submit() {
    const lotRatios: Record<string, number> = {};
    for (const [id, raw] of Object.entries(ratios)) {
      const v = Number(raw.replace(/[x\s]/gi, ""));
      if (raw.trim() && v > 0 && v <= 4) lotRatios[id] = v;
    }
    onSave(lotRatios);
  }

  return (
    <div className="flex flex-col gap-4">
      {brokers.map((b) => (
        <div key={b.id} className="grid grid-cols-[1fr_7rem] items-center gap-3">
          <Label htmlFor={`ratio-${b.id}`}>
            {b.alias} <span className="text-muted-foreground">· {b.brokerType}</span>
          </Label>
          <Input
            id={`ratio-${b.id}`}
            inputMode="decimal"
            placeholder={`${b.defaultLotRatio}x`}
            value={ratios[b.id] ?? ""}
            onChange={(e) => setRatios((r) => ({ ...r, [b.id]: e.target.value }))}
          />
        </div>
      ))}
      <Button className="self-start" onClick={submit} disabled={saving}>
        <Save />
        Save ratios
      </Button>
    </div>
  );
}

function HedgeLimitForm({
  data,
  saving,
  onSave,
}: {
  data: SettingsResponse;
  saving: boolean;
  onSave: (hedgeLimits: Record<string, number>) => void;
}) {
  const brokers = activeBrokers(data);
  const [limits, setLimits] = useState<Record<string, string>>(() =>
    Object.fromEntries(brokers.map((b) => [b.id, data.settings.hedgeLimits?.[b.id]?.toString() ?? ""])),
  );
  const invalid = Object.values(limits).some((raw) => raw.trim() !== "" && (!/^\d{1,3}$/.test(raw.trim()) || Number(raw) > 200));

  function submit() {
    onSave(Object.fromEntries(Object.entries(limits).filter(([, raw]) => raw.trim()).map(([id, raw]) => [id, Number(raw.trim())])));
  }

  return (
    <div className="flex flex-col gap-4">
      {brokers.map((b) => (
        <div key={b.id} className="grid grid-cols-[1fr_7rem] items-center gap-3">
          <Label htmlFor={`hedge-${b.id}`} className="flex-col items-start gap-0.5">
            <span>
              {b.alias} <span className="text-muted-foreground">· {b.brokerType}</span>
            </span>
            <span className="text-xs font-normal text-muted-foreground">
              {limits[b.id]?.trim()
                ? `fixed · automatic would be ${b.defaultHedgeLimit} at ${b.tradingLotRatio}x`
                : `automatic: ${b.defaultHedgeLimit} lots at ${b.tradingLotRatio}x`}
              {" · 25% more on days with no expiry traded"}
            </span>
          </Label>
          <Input
            id={`hedge-${b.id}`}
            inputMode="numeric"
            placeholder={`${b.defaultHedgeLimit} lots`}
            value={limits[b.id] ?? ""}
            onChange={(e) => setLimits((l) => ({ ...l, [b.id]: e.target.value }))}
          />
        </div>
      ))}
      <Button className="self-start" onClick={submit} disabled={saving || invalid}>
        <Save />
        Save hedge limits
      </Button>
    </div>
  );
}

function LinkedAccountsForm({
  data,
  saving,
  onSave,
}: {
  data: SettingsResponse;
  saving: boolean;
  onSave: (linkedAccounts: string[][]) => void;
}) {
  const brokers = activeBrokers(data);
  const groups = data.settings.linkedAccounts ?? [];
  const aliasOf = new Map(brokers.map((b) => [b.id, b.alias]));
  const free = brokers.filter((b) => !groups.some((g) => g.includes(b.id)));
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");

  return (
    <div className="flex flex-col gap-4">
      {groups.length ? (
        groups.map((g) => (
          <div key={g.join("|")} className="flex flex-wrap items-center gap-2 text-sm">
            {g.map((id, i) => (
              <span key={id} className="flex items-center gap-2">
                {i > 0 && <span className="text-muted-foreground">+</span>}
                <Badge variant="secondary">{aliasOf.get(id) ?? `${id} (not in AlgoTest)`}</Badge>
              </span>
            ))}
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => onSave(groups.filter((x) => x !== g))}>
              Unlink
            </Button>
          </div>
        ))
      ) : (
        <p className="text-sm text-muted-foreground">No linked accounts - every account gets its own lots.</p>
      )}
      {free.length >= 2 && (
        <div className="flex flex-wrap items-center gap-2">
          <Select value={first} onValueChange={setFirst}>
            <SelectTrigger size="sm" className="w-56">
              <SelectValue placeholder="Account" />
            </SelectTrigger>
            <SelectContent>
              {free.map((b) => (
                <SelectItem key={b.id} value={b.id} disabled={b.id === second}>
                  {b.alias}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-muted-foreground">+</span>
          <Select value={second} onValueChange={setSecond}>
            <SelectTrigger size="sm" className="w-56">
              <SelectValue placeholder="Same account on another broker" />
            </SelectTrigger>
            <SelectContent>
              {free.map((b) => (
                <SelectItem key={b.id} value={b.id} disabled={b.id === first}>
                  {b.alias}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            size="sm"
            disabled={saving || !first || !second || first === second}
            onClick={() => {
              onSave([...groups, [first, second]]);
              setFirst("");
              setSecond("");
            }}
          >
            <Save />
            Link
          </Button>
        </div>
      )}
    </div>
  );
}
