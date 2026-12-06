import type { Execution } from "@/lib/algotest/types";
import { legRealizedPnl, legSign, strategyKey } from "@/lib/analytics/positions";
import { istToMs } from "@/lib/analytics/time";

// Slippage = how much worse the broker fill was than the price AlgoTest's engine
// triggered on (trigger_price). Positive = cost to us, negative = price improvement.
//   Sell entry / Buy exit (we sell):  trigger - fill
//   Buy entry  / Sell exit (we buy):  fill - trigger

export interface SlippageFill {
  executionId: string;
  date: string;
  brokerId: string;
  brokerType: string;
  strategy: string;
  ticker: string;
  legId: string;
  symbol: string;
  option: string;
  side: "BUY" | "SELL"; // direction of this particular order
  phase: "entry" | "exit";
  trigger: number;
  fill: number;
  qty: number;
  points: number;
  rupees: number;
  pctOfPremium: number;
  latencyMs: number | null;
}

export function slippageFills(executions: Execution[]): SlippageFill[] {
  const out: SlippageFill[] = [];
  for (const e of executions) {
    for (const leg of e.legs) {
      const legIsShort = legSign(leg) === -1;
      for (const phase of ["entry", "exit"] as const) {
        const t = phase === "entry" ? leg.entry_trade : leg.exit_trade;
        if (!t || !(t.trigger_price > 0) || !(t.price > 0) || !(t.quantity > 0)) continue;
        const weSell = phase === "entry" ? legIsShort : !legIsShort;
        const points = weSell ? t.trigger_price - t.price : t.price - t.trigger_price;
        const trig = istToMs(t.trigger_timestamp);
        const traded = istToMs(t.traded_timestamp);
        out.push({
          executionId: e._id,
          date: e.creation_ts.slice(0, 10),
          brokerId: e.broker,
          brokerType: e.broker_type,
          strategy: strategyKey(e.name),
          ticker: e.ticker,
          legId: leg.id,
          symbol: leg.symbol,
          option: leg.option,
          side: weSell ? "SELL" : "BUY",
          phase,
          trigger: t.trigger_price,
          fill: t.price,
          qty: t.quantity,
          points,
          rupees: points * t.quantity,
          pctOfPremium: (points / t.trigger_price) * 100,
          latencyMs: Number.isFinite(trig) && Number.isFinite(traded) ? traded - trig : null,
        });
      }
    }
  }
  return out;
}

export interface SlippageGroup {
  key: string;
  fills: number;
  entryRupees: number;
  exitRupees: number;
  totalRupees: number;
  avgPoints: number;
  avgPct: number;
  grossPnl: number; // realized P&L before slippage is added back
  slippagePctOfPnl: number | null;
  executions: number;
}

export function groupSlippage(
  fills: SlippageFill[],
  executions: Execution[],
  keyOf: (f: { brokerId: string; strategy: string; date: string; ticker: string }) => string,
): SlippageGroup[] {
  const groups = new Map<string, SlippageGroup & { _pts: number; _pct: number; _ids: Set<string> }>();
  const get = (key: string) => {
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        fills: 0,
        entryRupees: 0,
        exitRupees: 0,
        totalRupees: 0,
        avgPoints: 0,
        avgPct: 0,
        grossPnl: 0,
        slippagePctOfPnl: null,
        executions: 0,
        _pts: 0,
        _pct: 0,
        _ids: new Set(),
      };
      groups.set(key, g);
    }
    return g;
  };

  for (const f of fills) {
    const g = get(keyOf(f));
    g.fills += 1;
    g[f.phase === "entry" ? "entryRupees" : "exitRupees"] += f.rupees;
    g.totalRupees += f.rupees;
    g._pts += f.points;
    g._pct += f.pctOfPremium;
  }
  for (const e of executions) {
    const g = get(keyOf({ brokerId: e.broker, strategy: strategyKey(e.name), date: e.creation_ts.slice(0, 10), ticker: e.ticker }));
    g._ids.add(e._id);
    g.grossPnl += e.legs.reduce((s, l) => s + legRealizedPnl(l), 0);
  }

  return [...groups.values()]
    .map(({ _pts, _pct, _ids, ...g }) => ({
      ...g,
      executions: _ids.size,
      avgPoints: g.fills ? _pts / g.fills : 0,
      avgPct: g.fills ? _pct / g.fills : 0,
      // P&L as it would have been with fills exactly at trigger prices.
      slippagePctOfPnl: g.grossPnl + g.totalRupees !== 0 ? (g.totalRupees / Math.abs(g.grossPnl + g.totalRupees)) * 100 : null,
    }))
    .sort((a, b) => b.totalRupees - a.totalRupees);
}
