"use client";

import Link from "next/link";
import useSWR from "swr";

import { Badge } from "@/components/ui/badge";
import { fetcher } from "@/lib/fetcher";
import type { CarryOver } from "@/lib/server/services/reconcile";
import { cn } from "@/lib/utils";

export interface WatcherAlertDto {
  id: string;
  label: string;
  severity: "stopped" | "stale-lock";
  message: string;
  silentForMs: number | null;
  lastBeatAt: string | null;
  lastDetail: string | null;
}

export interface StatusResponse {
  marketOpen: boolean;
  algotest: { hasCredentials: boolean; connected: boolean; expiresAt: number | null; refreshedAt: string | null };
  fyers: { configured: boolean; connected: boolean; expiresAt: number | null; canAutoRefresh: boolean };
  brokerApis: { configured: number; connected: number; total: number };
  marginAlerts: { incidents: number; openNakedLegs: number };
  positionMismatches: number;
  carryovers: { brokerId: string; alias: string; legs: CarryOver[] }[];
  watchers?: {
    expected: boolean;
    alerts: WatcherAlertDto[];
    watchers: {
      id: string;
      label: string;
      ok: boolean;
      lastBeatAt: string | null;
      ageMs: number | null;
      lastDetail: string | null;
      staleAfterMs: number;
    }[];
  };
}

function Dot({ ok }: { ok: boolean }) {
  return <span className={cn("size-2 rounded-full", ok ? "bg-emerald-500" : "bg-amber-500")} />;
}

export function StatusBadges() {
  const { data } = useSWR<StatusResponse>("/api/status", fetcher, { refreshInterval: 30_000 });
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {!!data?.positionMismatches && (
        <Link href="/positions">
          <Badge variant="outline" className="gap-1.5 border-rose-500/50 text-rose-400">
            {data.positionMismatches} broker position mismatch{data.positionMismatches > 1 ? "es" : ""}
          </Badge>
        </Link>
      )}
      {!!data?.marginAlerts.incidents && (
        <Link href="/retries">
          <Badge
            variant="outline"
            className={cn(
              "gap-1.5",
              data.marginAlerts.openNakedLegs ? "border-rose-500/50 text-rose-400" : "border-amber-500/50 text-amber-400",
            )}
          >
            {data.marginAlerts.openNakedLegs
              ? `${data.marginAlerts.openNakedLegs} naked leg${data.marginAlerts.openNakedLegs > 1 ? "s" : ""} open`
              : `${data.marginAlerts.incidents} margin rejection${data.marginAlerts.incidents > 1 ? "s" : ""}`}
          </Badge>
        </Link>
      )}
      <Badge variant="outline" className="gap-1.5">
        <Dot ok={!!data?.marketOpen} />
        Market {data ? (data.marketOpen ? "open" : "closed") : "…"}
      </Badge>
      <Link href="/settings">
        <Badge variant="outline" className="gap-1.5">
          <Dot ok={!!data?.algotest.connected} />
          AlgoTest {!data ? "…" : data.algotest.connected ? "connected" : "login needed"}
        </Badge>
      </Link>
      <Link href="/settings">
        <Badge variant="outline" className="gap-1.5">
          <Dot ok={!!data && data.brokerApis.connected === data.brokerApis.total} />
          Broker APIs {data ? `${data.brokerApis.connected}/${data.brokerApis.total}` : "…"}
        </Badge>
      </Link>
      <Link href="/settings">
        <Badge variant="outline" className="gap-1.5">
          <Dot ok={!!data?.fyers.connected} />
          Fyers {!data ? "…" : data.fyers.connected ? "connected" : data.fyers.configured ? "not connected" : "not configured"}
        </Badge>
      </Link>
    </div>
  );
}
