"use client";

import Link from "next/link";

import { inrCompact } from "@/lib/format";
import type { RiskReport, Tone } from "@/lib/server/services/risk";
import { cn } from "@/lib/utils";

const TONE_TEXT: Record<Tone, string> = { ok: "text-emerald-400", warn: "text-amber-400", bad: "text-rose-400" };

/** One line for the P&L tile: worst loss from here on a rally and on a fall, coloured by the positioning verdict. */
export function RiskLine({ data }: { data: RiskReport | undefined }) {
  if (!data?.accounts.length) return null;
  const up = data.accounts.reduce((s, a) => s + a.worstUp, 0);
  const down = data.accounts.reduce((s, a) => s + a.worstDown, 0);
  const tone = data.tickers.reduce<Tone>((t, x) => (x.verdict.tone === "bad" || t === "bad" ? "bad" : x.verdict.tone === "warn" ? "warn" : t), "ok");
  const move = data.moves.at(-1);
  const title = [
    `Largest loss from here within a ${move}% move, all accounts, with live SLs applied`,
    ...data.tickers.map((t) => `${t.ticker}: ${t.verdict.text}`),
  ].join("\n");

  return (
    <Link href="/risk" title={title} className="block hover:text-foreground">
      worst ↑ {up < 0 ? inrCompact(up) : "none"} · ↓ {down < 0 ? inrCompact(down) : "none"}
      <span className={cn("ml-1", TONE_TEXT[tone])}>· {tone === "ok" ? "trend ok" : tone === "warn" ? "check" : "against trend"}</span>
    </Link>
  );
}
