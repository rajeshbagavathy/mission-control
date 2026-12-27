"use client";

import { RefreshCw } from "lucide-react";
import { useState } from "react";
import useSWR from "swr";

import { ErrorNote, PageHeader } from "@/components/kpi";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fetcher } from "@/lib/fetcher";
import { BROKER_COLORS, clock, inr, num, pnlClass } from "@/lib/format";
import type { PositionRow, PositionStatus, PositionsReport } from "@/lib/server/services/reconcile";
import { cn } from "@/lib/utils";

type Account = PositionsReport["accounts"][number];

const STATUS: Record<PositionStatus, { label: string; className: string }> = {
  match: { label: "match", className: "border-emerald-500/40 text-emerald-400" },
  "qty-differs": { label: "qty differs", className: "border-rose-500/50 text-rose-400" },
  "missing-at-broker": { label: "missing at broker", className: "border-rose-500/50 text-rose-400" },
  "extra-at-broker": { label: "only at broker", className: "border-amber-500/50 text-amber-400" },
  "carried-over": { label: "carried over - unmanaged", className: "border-rose-500 bg-rose-500/15 text-rose-300" },
  closed: { label: "closed", className: "text-muted-foreground" },
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "NIFTY|2026-11-03|PE|22800" -> "NIFTY 03 Nov 22800 PE" */
function contractLabel(row: PositionRow): string {
  if (!row.contract) return row.symbol;
  const [ticker, expiry, type, strike] = row.contract.split("|");
  const date = `${expiry.slice(8, 10)} ${MONTHS[Number(expiry.slice(5, 7)) - 1] ?? ""}`;
  return type === "FUT" ? `${ticker} ${date} FUT` : `${ticker} ${date} ${strike} ${type}`;
}

export function PositionsView() {
  const { data, error, isLoading, isValidating, mutate } = useSWR<PositionsReport>("/api/positions", fetcher, {
    refreshInterval: (d) => (d?.marketOpen ? 15_000 : 120_000),
    keepPreviousData: true,
  });
  const [showClosed, setShowClosed] = useState(false);

  const accounts = data?.accounts ?? [];
  const compared = accounts.filter((a) => a.enabled);
  const off = accounts.filter((a) => !a.enabled);
  const colorOf = new Map(accounts.map((a, i) => [a.brokerId, BROKER_COLORS[i % BROKER_COLORS.length]]));

  return (
    <>
      <PageHeader
        title="Broker positions vs AlgoTest"
        description={
          data
            ? `F&O net quantity per contract from each broker's own API against the legs AlgoTest holds open · checked ${clock(data.checkedAt)}`
            : "Loading positions…"
        }
      >
        <div className="flex items-center gap-2">
          <Switch id="show-closed" checked={showClosed} onCheckedChange={setShowClosed} />
          <Label htmlFor="show-closed" className="text-sm font-normal">
            Show closed contracts
          </Label>
        </div>
        <Button variant="outline" size="sm" onClick={() => mutate()} disabled={isValidating}>
          <RefreshCw className={cn(isValidating && "animate-spin")} />
          Refresh
        </Button>
      </PageHeader>
      <ErrorNote error={error} />

      <div className="flex flex-col gap-4">
        {isLoading && [0, 1].map((i) => <Skeleton key={i} className="h-80 rounded-xl" />)}
        {compared.map((a) => (
          <AccountCard key={a.brokerId} account={a} color={colorOf.get(a.brokerId)!} showClosed={showClosed} />
        ))}
        {data && !compared.length && (
          <p className="py-8 text-center text-sm text-muted-foreground">No account has a broker API connected - add keys in Settings → Broker APIs.</p>
        )}
        {off.length > 0 && (
          <p className="text-sm text-muted-foreground">
            Not compared (broker API off): {off.map((a) => a.alias).join(", ")}.
          </p>
        )}
      </div>
    </>
  );
}

function AccountCard({ account: a, color, showClosed }: { account: Account; color: string; showClosed: boolean }) {
  const confirmed = a.mismatches.filter((m) => m.confirmed).length;
  const settling = a.mismatches.length - confirmed;
  const rows = a.rows.filter((r) => showClosed || r.status !== "closed");
  const closedCount = a.rows.length - a.rows.filter((r) => r.status !== "closed").length;
  const brokerTotal = a.brokerPnl ? a.brokerPnl.open + a.brokerPnl.booked : null;
  const diff = brokerTotal !== null ? brokerTotal - a.algotestPnl.total : null;
  const algotestOpen = a.rows.filter((r) => r.algotestQty !== 0).length;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <span className="size-2.5 rounded-full" style={{ background: color }} />
          {a.alias}
          {(() => {
            const tickers = [...new Set(a.rows.map((r) => r.contract?.split("|")[0]).filter(Boolean))];
            return tickers.length ? <span className="text-sm font-normal text-muted-foreground">{tickers.join(", ")}</span> : null;
          })()}
          {a.carryovers.length > 0 && (
            <Badge className="bg-rose-600 text-white">
              {a.carryovers.length} carried over from an earlier day{a.carryovers.some((c) => !c.verified) && " (AlgoTest history)"}
            </Badge>
          )}
          {a.error ? null : confirmed ? (
            <Badge variant="outline" className="border-rose-500/50 text-rose-400">
              {confirmed} mismatch{confirmed > 1 ? "es" : ""}
            </Badge>
          ) : settling ? (
            <Badge variant="outline" className="border-amber-500/50 text-amber-400">
              settling
            </Badge>
          ) : (
            <Badge variant="outline" className="border-emerald-500/40 text-emerald-400">
              in sync
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          A difference that lasts over a minute is flagged - typically a leg left behind by a rejected or errored strategy, or a manual
          trade outside AlgoTest.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {a.error && <p className="text-sm text-amber-400">{a.error}</p>}
        {!a.error && (
          <>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Stat label="Open contracts" value={`${a.brokerPositions} broker · ${algotestOpen} AlgoTest`} />
              <Stat
                label="Broker P&L"
                value={inr(brokerTotal)}
                valueClassName={pnlClass(brokerTotal)}
                sub={a.brokerPnl ? `open ${inr(a.brokerPnl.open)} · booked ${inr(a.brokerPnl.booked)}` : undefined}
              />
              <Stat
                label="AlgoTest P&L"
                value={inr(a.algotestPnl.total)}
                valueClassName={pnlClass(a.algotestPnl.total)}
                sub={`booked ${inr(a.algotestPnl.booked)}`}
              />
              <Stat
                label="Broker minus AlgoTest"
                value={inr(diff)}
                valueClassName={diff !== null && Math.abs(diff) >= 500 ? pnlClass(diff) : "text-muted-foreground"}
                sub="LTP timing, manual or unmanaged legs"
              />
            </div>

            {rows.length ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Contract</TableHead>
                    <TableHead>AlgoTest strategy</TableHead>
                    <TableHead className="text-right">AlgoTest qty</TableHead>
                    <TableHead className="text-right">Broker qty</TableHead>
                    <TableHead className="text-right">LTP</TableHead>
                    <TableHead className="text-right">Open P&L</TableHead>
                    <TableHead className="text-right">Booked</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <PositionTableRow key={r.key} row={r} />
                  ))}
                </TableBody>
              </Table>
            ) : (
              <p className="text-sm text-muted-foreground">No open F&O positions at the broker or in AlgoTest.</p>
            )}
            {!showClosed && closedCount > 0 && (
              <p className="text-xs text-muted-foreground">{closedCount} contracts closed today are hidden.</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function PositionTableRow({ row: r }: { row: PositionRow }) {
  const mismatch = r.status !== "match" && r.status !== "closed";
  const style = STATUS[r.status];
  return (
    <TableRow className={cn(r.status === "closed" && "text-muted-foreground", mismatch && !r.confirmed && "opacity-60")}>
      <TableCell className="font-mono text-xs" title={r.symbol}>
        {contractLabel(r)}
      </TableCell>
      <TableCell className="max-w-72 truncate font-mono text-xs text-muted-foreground" title={r.strategies.join("\n")}>
        {r.strategies.length ? r.strategies.join(", ") : "—"}
      </TableCell>
      <TableCell className="text-right tabular-nums">{r.algotestQty}</TableCell>
      <TableCell className={cn("text-right tabular-nums", mismatch && r.confirmed && "font-medium text-rose-400")}>{r.brokerQty}</TableCell>
      <TableCell className="text-right tabular-nums">{r.ltp !== null ? num(r.ltp) : "—"}</TableCell>
      <TableCell className={cn("text-right tabular-nums", r.brokerQty !== 0 && pnlClass(r.brokerOpenPnl))}>
        {r.brokerQty !== 0 ? inr(r.brokerOpenPnl) : "—"}
      </TableCell>
      <TableCell className={cn("text-right tabular-nums", r.brokerBookedPnl ? pnlClass(r.brokerBookedPnl) : "text-muted-foreground")}>
        {r.brokerBookedPnl ? inr(r.brokerBookedPnl) : "—"}
      </TableCell>
      <TableCell>
        <Badge variant="outline" className={style.className}>
          {mismatch && !r.confirmed ? `${style.label} (settling)` : style.label}
        </Badge>
        {mismatch && r.firstSeen && <span className="ml-1.5 text-xs text-muted-foreground tabular-nums">since {clock(r.firstSeen)}</span>}
      </TableCell>
    </TableRow>
  );
}

function Stat({ label, value, sub, valueClassName }: { label: string; value: string; sub?: string; valueClassName?: string }) {
  return (
    <div className="rounded-lg border px-3 py-2">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={cn("text-lg font-semibold tabular-nums", valueClassName)}>{value}</p>
      {sub && <p className="text-xs text-muted-foreground">{sub}</p>}
    </div>
  );
}
