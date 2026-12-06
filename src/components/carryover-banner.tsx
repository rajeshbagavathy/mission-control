"use client";

import { TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import type { StatusResponse } from "@/components/status-bar";
import { Button } from "@/components/ui/button";
import { fetcher, send } from "@/lib/fetcher";
import { num } from "@/lib/format";

const dayLabel = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** Shown on every page while legs opened on an earlier day are still open with nothing in AlgoTest managing them. */
export function CarryoverBanner() {
  const { data, mutate } = useSWR<StatusResponse>("/api/status", fetcher, { refreshInterval: 30_000 });
  const [busy, setBusy] = useState<string | null>(null);
  const accounts = data?.carryovers ?? [];
  if (!accounts.length) return null;
  const legCount = accounts.reduce((n, a) => n + a.legs.length, 0);

  async function acknowledge(brokerId: string, keys: string[]) {
    setBusy(brokerId);
    try {
      await send("/api/positions/carryover-ack", "POST", { brokerId, keys });
      await mutate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div role="alert" className="border-b-2 border-rose-500 bg-rose-950/80 px-6 py-4 text-rose-50">
      <div className="flex items-start gap-3">
        <TriangleAlert className="mt-0.5 size-7 shrink-0 text-rose-400" />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div>
            <p className="text-lg font-semibold">
              {legCount} position{legCount === 1 ? "" : "s"} carried over from an earlier day {legCount === 1 ? "is" : "are"} still open
            </p>
            <p className="text-sm text-rose-200">
              The AlgoTest strategies that opened them have stopped, so nothing will exit them - no stop-loss, no exit time. Square them
              off at the broker unless you meant to hold them.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            {accounts.map((a) => {
              const unverified = a.legs.filter((l) => !l.verified);
              return (
                <div key={a.brokerId} className="min-w-72 rounded-md border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-sm">
                  <p className="mb-1 font-medium">{a.alias}</p>
                  <ul className="flex flex-col gap-0.5 font-mono text-xs">
                    {a.legs.map((l) => (
                      <li key={l.key} className="flex justify-between gap-4">
                        <span>
                          {l.qty > 0 ? "BUY" : "SELL"} {l.symbol} × {Math.abs(l.qty)}
                        </span>
                        <span className="text-rose-300">
                          {l.ltp !== null && `LTP ${num(l.ltp)} · `}from {dayLabel(l.openedOn)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {unverified.length > 0 && (
                    <div className="mt-2 flex items-center justify-between gap-3 text-xs text-rose-200">
                      <span>From AlgoTest history - this account&apos;s broker API is off, so check the broker yourself.</span>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy === a.brokerId}
                        onClick={() => acknowledge(a.brokerId, unverified.map((l) => l.key))}
                      >
                        I&apos;ve closed these
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <Link href="/positions" className="text-sm text-rose-200 underline underline-offset-2 hover:text-rose-50">
            Broker positions vs AlgoTest
          </Link>
        </div>
      </div>
    </div>
  );
}
