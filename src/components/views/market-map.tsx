"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { inr, inrCompact, pct } from "@/lib/format";
import type { KeyLevel, LevelGroup, MapCandle, MarketMap, OiRow } from "@/lib/server/services/market-map";
import type { PayoffResponse } from "@/lib/server/services/payoff";

/**
 * One price axis, three panels: today's candles, the payoff turned sideways (P&L left to right) and
 * open interest by strike. Levels run across all three as horizontal lines.
 */

export type OiMode = "oi" | "chg";

const DEFAULT_HEIGHT = 560;
const TOP = 26;
const BOTTOM = 24;
const AXIS = 56;
const GUTTER = 132;
const GAP = 14;
const SESSION_START = 9 * 60 + 15;
const BAR_MIN = 1; // candle width in minutes; keep in sync with CANDLE_MIN in services/market-map.ts
const SLOTS = 375; // 1-minute candles 09:15-15:29
const LABEL_GAP = 13;
const GREEN = "rgb(16 185 129)";
const RED = "rgb(244 63 94)";
const VIOLET = "rgb(139 92 246)";
const LEVEL_STYLE: Record<LevelGroup | "spot", { stroke: string; dash: string; text: string }> = {
  day: { stroke: "var(--level-day)", dash: "4 4", text: "var(--level-day-text)" },
  sl: { stroke: "var(--level-sl)", dash: "2 3", text: "var(--level-sl-text)" },
  oi: { stroke: "var(--level-oi)", dash: "6 3", text: "var(--level-oi-text)" },
  be: { stroke: "var(--muted-foreground)", dash: "1 3", text: "var(--muted-foreground)" },
  em: { stroke: VIOLET, dash: "5 3", text: VIOLET },
  spot: { stroke: "var(--chart-2)", dash: "", text: "var(--foreground)" },
};

const price = (v: number) => Math.round(v).toLocaleString("en-IN");
const premium = (v: number) => v.toLocaleString("en-IN", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const contracts = (v: number) => (Math.abs(v) >= 1e7 ? `${(v / 1e7).toFixed(2)}Cr` : `${(v / 1e5).toFixed(1)}L`);
const minutesOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

function niceStep(span: number, target: number): number {
  const steps = [5, 10, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000];
  return steps.find((s) => span / s <= target) ?? steps.at(-1)!;
}

interface Level extends KeyLevel {
  kind: LevelGroup | "spot";
}

/** Strikes in view with the most call OI above spot and the most put OI below it. */
function oiWalls(rows: OiRow[], spot: number): Level[] {
  const above = rows.filter((r) => r.strike >= spot);
  const below = rows.filter((r) => r.strike <= spot);
  const out: Level[] = [];
  if (above.length) {
    const r = above.reduce((a, b) => (b.ceOi > a.ceOi ? b : a));
    out.push({ price: r.strike, label: "Call wall", group: "oi", kind: "oi", detail: `${contracts(r.ceOi)} calls open at ${r.strike} - sellers defend it, often resistance` });
  }
  if (below.length) {
    const r = below.reduce((a, b) => (b.peOi > a.peOi ? b : a));
    out.push({ price: r.strike, label: "Put wall", group: "oi", kind: "oi", detail: `${contracts(r.peOi)} puts open at ${r.strike} - sellers defend it, often support` });
  }
  return out;
}

/** Push labels apart so none overlap, keeping them inside [min, max]. */
function spread(ys: number[], min: number, max: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const placed = order.map((o) => o.y);
  for (let k = 1; k < placed.length; k++) placed[k] = Math.max(placed[k], placed[k - 1] + LABEL_GAP);
  const overflow = placed.length ? placed.at(-1)! - max : 0;
  if (overflow > 0) {
    placed[placed.length - 1] -= overflow;
    for (let k = placed.length - 2; k >= 0; k--) placed[k] = Math.min(placed[k], placed[k + 1] - LABEL_GAP);
  }
  const out = new Array<number>(ys.length);
  order.forEach((o, k) => (out[o.i] = Math.max(min, placed[k])));
  return out;
}

export function MarketMapChart({
  payoff,
  map,
  groups,
  oiMode,
  height: H = DEFAULT_HEIGHT,
}: {
  payoff: PayoffResponse;
  map: MarketMap | undefined;
  groups: LevelGroup[];
  oiMode: OiMode;
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const p = payoff.payoff!;
  const spot = payoff.spot!;
  const lo = p.points[0].spot;
  const hi = p.points.at(-1)!.spot;

  const plotW = Math.max(width - AXIS - GUTTER - 2 * GAP, 300);
  const candleL = AXIS;
  const candleW = plotW * 0.46;
  const payoffL = candleL + candleW + GAP;
  const payoffW = plotW * 0.3;
  const oiL = payoffL + payoffW + GAP;
  const oiW = plotW * 0.24;
  const right = oiL + oiW;
  const innerH = H - TOP - BOTTOM;

  const y = (v: number) => TOP + ((hi - v) / (hi - lo)) * innerH;
  const priceAt = (py: number) => hi - ((py - TOP) / innerH) * (hi - lo);

  const rows = useMemo(() => (map?.oi?.rows ?? []).filter((r) => r.strike >= lo && r.strike <= hi), [map?.oi?.rows, lo, hi]);

  const levels = useMemo<Level[]>(() => {
    const out: Level[] = (map?.levels ?? []).map((l) => ({ ...l, kind: l.group }));
    out.push(...oiWalls(rows, spot));
    p.breakevens.forEach((b) => out.push({ price: b, label: "Breakeven", group: "be", kind: "be", detail: "Expiry payoff crosses zero" }));
    return out.filter((l) => groups.includes(l.group) && l.price >= lo && l.price <= hi);
  }, [map?.levels, rows, spot, p.breakevens, groups, lo, hi]);

  if (!width) return <div ref={ref} className="w-full" style={{ height: H }} />;

  // Candles: x by time slot across the whole session so progress through the day is visible.
  const slotW = candleW / SLOTS;
  const xSlot = (t: string) => candleL + ((minutesOf(t) - SESSION_START) / BAR_MIN) * slotW + slotW / 2;
  const candles = map?.candles ?? [];

  // ATM straddle: one 1-minute line over the candles, on its own scale (labelled at the panel's right edge).
  const sPts = groups.includes("em") ? (map?.straddle?.points ?? []) : [];
  const lastS = sPts.at(-1) ?? null;
  const xMin = (t: string) => candleL + ((minutesOf(t) - SESSION_START + 0.5) / BAR_MIN) * slotW;
  const sVals = sPts.map((q) => q.straddle);
  const sPad = (Math.max(...sVals, 1) - Math.min(...sVals, 0)) * 0.08 || 1;
  const sHi = sPts.length ? Math.max(...sVals) + sPad : 1;
  const sLo = sPts.length ? Math.max(0, Math.min(...sVals) - sPad) : 0;
  const yS = (v: number) => TOP + ((sHi - v) / (sHi - sLo)) * innerH;
  const straddleLine = sPts.map((q, i) => `${i ? "L" : "M"}${xMin(q.t).toFixed(1)},${yS(q.straddle).toFixed(1)}`).join(" ");
  const sTickStep = niceStep(sHi - sLo, 4);
  const sTicks: number[] = [];
  for (let v = Math.ceil(sLo / sTickStep) * sTickStep; v <= sHi; v += sTickStep) sTicks.push(v);
  const sOpen = sPts[0] ?? null;
  const pointNear = (px: number) => {
    const m = ((px - candleL) / slotW) * BAR_MIN + SESSION_START - 0.5;
    if (!sPts.length) return null;
    const best = sPts.reduce((a, b) => (Math.abs(minutesOf(b.t) - m) < Math.abs(minutesOf(a.t) - m) ? b : a));
    return Math.abs(minutesOf(best.t) - m) <= 3 ? best : null;
  };

  // Payoff: P&L on the horizontal axis.
  const vals = p.points.flatMap((x) => [x.expiry, x.now]);
  let pMin = Math.min(0, ...vals);
  let pMax = Math.max(0, ...vals);
  const pad = (pMax - pMin) * 0.06 || 1;
  pMin -= pad;
  pMax += pad;
  const xP = (v: number) => payoffL + ((v - pMin) / (pMax - pMin)) * payoffW;
  const x0 = xP(0);
  const expiryPath = [
    `M${x0},${y(p.points[0].spot)}`,
    ...p.points.map((pt) => `L${xP(pt.expiry)},${y(pt.spot)}`),
    `L${x0},${y(p.points.at(-1)!.spot)}Z`,
  ].join(" ");
  const expiryLine = p.points.map((pt, i) => `${i ? "L" : "M"}${xP(pt.expiry)},${y(pt.spot)}`).join(" ");
  const nowLine = p.points.map((pt, i) => `${i ? "L" : "M"}${xP(pt.now)},${y(pt.spot)}`).join(" ");

  // Open interest bars: calls just above each strike line, puts just below.
  const step = rows.length > 1 ? Math.min(...rows.slice(1).map((r, i) => r.strike - rows[i].strike)) : 50;
  const barH = Math.max(1, Math.min(10, (step / (hi - lo)) * innerH * 0.42));
  const ceOf = (r: OiRow) => (oiMode === "oi" ? r.ceOi : r.ceChg);
  const peOf = (r: OiRow) => (oiMode === "oi" ? r.peOi : r.peChg);
  const oiMax = Math.max(1, ...rows.flatMap((r) => [Math.abs(ceOf(r)), Math.abs(peOf(r))]));
  const oiBase = oiMode === "oi" ? oiL : oiL + oiW / 2;
  const oiScale = oiMode === "oi" ? oiW / oiMax : oiW / 2 / oiMax;
  const held = new Map<string, number>();
  for (const l of payoff.legs) if (l.kind !== "FUT") held.set(`${l.strike}${l.kind}`, (held.get(`${l.strike}${l.kind}`) ?? 0) + l.side * l.qty);

  const tickStep = niceStep(hi - lo, 10);
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / tickStep) * tickStep; v <= hi; v += tickStep) ticks.push(v);

  const all: Level[] = [{ price: spot, label: "Spot", group: "day", kind: "spot" }, ...levels];
  const labelYs = spread(all.map((l) => y(l.price)), TOP + 4, H - BOTTOM - 2);

  // Hover read-out.
  const hp = hover ? priceAt(hover.y) : null;
  const inPlot = hover && hover.y >= TOP && hover.y <= H - BOTTOM && hover.x >= candleL && hover.x <= right;
  const nearestPt = hp !== null ? p.points.reduce((a, b) => (Math.abs(b.spot - hp) < Math.abs(a.spot - hp) ? b : a)) : null;
  const nearestRow = hp !== null && rows.length ? rows.reduce((a, b) => (Math.abs(b.strike - hp) < Math.abs(a.strike - hp) ? b : a)) : null;
  const hoverCandle: MapCandle | null =
    hover && hover.x >= candleL && hover.x < candleL + candleW
      ? (candles.find((c) => Math.abs(xSlot(c.t) - hover.x) <= slotW / 2) ?? null)
      : null;
  const nearLevels = hover ? all.filter((l) => Math.abs(y(l.price) - hover.y) <= 6) : [];
  const hoverS = inPlot && hover.x >= candleL && hover.x < candleL + candleW ? pointNear(hover.x) : null;

  return (
    <div ref={ref} className="relative w-full select-none">
      <svg
        width={width}
        height={H}
        className="block"
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setHover({ x: e.clientX - r.left, y: e.clientY - r.top });
        }}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <clipPath id="mm-plot">
            <rect x={candleL} y={TOP} width={right - candleL} height={innerH} />
          </clipPath>
          <clipPath id="mm-gain">
            <rect x={x0} y={TOP} width={payoffL + payoffW - x0} height={innerH} />
          </clipPath>
          <clipPath id="mm-loss">
            <rect x={payoffL} y={TOP} width={x0 - payoffL} height={innerH} />
          </clipPath>
        </defs>

        {/* panel titles */}
        <g fontSize={11} fill="var(--muted-foreground)">
          <text x={candleL} y={14}>
            {payoff.ticker} today · 1-min{map?.candleSource === "algotest" ? " (closes only)" : ""}
            {lastS && <tspan fill={VIOLET}> · ATM straddle, 1-min (right scale)</tspan>}
          </text>
          <text x={payoffL} y={14}>
            Payoff · <tspan fill={GREEN}>expiry</tspan> · <tspan fill="var(--chart-2)">T+0</tspan>
          </text>
          <text x={oiL} y={14}>
            {oiMode === "oi" ? "Open interest" : "OI change"}
            {map?.oi ? ` · ${map.oi.expiry.slice(0, 5)}` : ""}
            {map?.oi?.pcr ? ` · PCR ${map.oi.pcr.toFixed(2)}` : ""}
          </text>
        </g>

        {/* grid + price axis */}
        <g fontSize={10} fill="var(--muted-foreground)">
          {ticks.map((v) => (
            <g key={v}>
              <line x1={candleL} x2={right} y1={y(v)} y2={y(v)} stroke="var(--border)" strokeDasharray="2 4" />
              <text x={AXIS - 6} y={y(v) + 3} textAnchor="end">
                {price(v)}
              </text>
            </g>
          ))}
        </g>
        {[candleL, payoffL, oiL].map((x, i) => (
          <rect key={i} x={x} y={TOP} width={[candleW, payoffW, oiW][i]} height={innerH} fill="none" stroke="var(--border)" />
        ))}

        <g clipPath="url(#mm-plot)">
          {/* candles */}
          {candles.map((c) => {
            const up = c.c >= c.o;
            const x = xSlot(c.t);
            const top = y(Math.max(c.o, c.c));
            const bodyH = Math.max(1, Math.abs(y(c.o) - y(c.c)));
            const color = up ? GREEN : RED;
            return (
              <g key={c.t}>
                <line x1={x} x2={x} y1={y(c.h)} y2={y(c.l)} stroke={color} />
                <rect x={x - Math.max(1, slotW * 0.32)} y={top} width={Math.max(2, slotW * 0.64)} height={bodyH} fill={color} />
              </g>
            );
          })}

          {/* ATM straddle premium, minute by minute */}
          {sPts.length > 1 && (
            <g pointerEvents="none">
              <path d={straddleLine} fill="none" stroke={VIOLET} strokeWidth={2} strokeLinejoin="round" />
              <circle cx={xMin(lastS!.t)} cy={yS(lastS!.straddle)} r={3} fill={VIOLET} />
            </g>
          )}

          {/* payoff, sideways */}
          <line x1={x0} x2={x0} y1={TOP} y2={H - BOTTOM} stroke="var(--muted-foreground)" />
          <path d={expiryPath} fill={GREEN} fillOpacity={0.18} clipPath="url(#mm-gain)" />
          <path d={expiryPath} fill={RED} fillOpacity={0.18} clipPath="url(#mm-loss)" />
          <path d={expiryLine} fill="none" stroke={GREEN} strokeWidth={1.5} clipPath="url(#mm-gain)" />
          <path d={expiryLine} fill="none" stroke={RED} strokeWidth={1.5} clipPath="url(#mm-loss)" />
          <path d={nowLine} fill="none" stroke="var(--chart-2)" strokeWidth={2} />

          {/* open interest */}
          {oiMode === "chg" && <line x1={oiBase} x2={oiBase} y1={TOP} y2={H - BOTTOM} stroke="var(--muted-foreground)" />}
          {rows.map((r) => {
            const yy = y(r.strike);
            const ce = ceOf(r);
            const pe = peOf(r);
            return (
              <g key={r.strike}>
                <rect x={Math.min(oiBase, oiBase + ce * oiScale)} y={yy - barH} width={Math.abs(ce * oiScale)} height={barH} fill={RED} fillOpacity={0.75} />
                <rect x={Math.min(oiBase, oiBase + pe * oiScale)} y={yy} width={Math.abs(pe * oiScale)} height={barH} fill={GREEN} fillOpacity={0.75} />
                {(["CE", "PE"] as const).map((k) =>
                  held.get(`${r.strike}${k}`) ? (
                    <circle
                      key={k}
                      cx={oiL + oiW - 5}
                      cy={k === "CE" ? yy - barH / 2 : yy + barH / 2}
                      r={2.5}
                      fill={held.get(`${r.strike}${k}`)! < 0 ? "var(--level-sl)" : "var(--foreground)"}
                    >
                      <title>{`We hold ${held.get(`${r.strike}${k}`)} qty of ${r.strike} ${k}`}</title>
                    </circle>
                  ) : null,
                )}
              </g>
            );
          })}
        </g>

        {/* levels across all panels, labels in the right gutter */}
        {all.map((l, i) => {
          const s = LEVEL_STYLE[l.kind];
          const ly = y(l.price);
          const ty = labelYs[i];
          return (
            <g key={`${l.label}-${l.price}-${i}`}>
              <line x1={candleL} x2={right} y1={ly} y2={ly} stroke={s.stroke} strokeDasharray={s.dash} strokeWidth={l.kind === "spot" ? 1.5 : 1} opacity={0.85} />
              <path d={`M${right},${ly} L${right + 8},${ty}`} stroke={s.stroke} opacity={0.6} fill="none" />
              <text x={right + 11} y={ty + 3.5} fontSize={10.5} fill={s.text} fontWeight={l.kind === "spot" ? 600 : 400}>
                {l.label} {price(l.price)}
                <title>{l.detail ?? l.label}</title>
              </text>
            </g>
          );
        })}

        {/* x axes */}
        <g fontSize={10} fill="var(--muted-foreground)">
          {[10, 11, 12, 13, 14, 15].map((h) => {
            const x = xSlot(`${h}:00`) - slotW / 2;
            return (
              <text key={h} x={x} y={H - 8} textAnchor="middle">
                {h}:00
              </text>
            );
          })}
          <text x={payoffL + 2} y={H - 8}>
            {inrCompact(pMin)}
          </text>
          <text x={x0} y={H - 8} textAnchor="middle">
            0
          </text>
          <text x={payoffL + payoffW - 2} y={H - 8} textAnchor="end">
            {inrCompact(pMax)}
          </text>
          {oiMode === "oi" ? (
            <text x={oiL + oiW - 2} y={H - 8} textAnchor="end">
              {contracts(oiMax)}
            </text>
          ) : (
            <>
              <text x={oiL + 2} y={H - 8}>
                −{contracts(oiMax)}
              </text>
              <text x={oiL + oiW - 2} y={H - 8} textAnchor="end">
                +{contracts(oiMax)}
              </text>
            </>
          )}
        </g>

        {/* straddle scale, inside the candles panel's right edge */}
        {lastS && (
          <g fontSize={10} fill={VIOLET} textAnchor="end" pointerEvents="none">
            {sTicks.map((v) => (
              <text key={v} x={candleL + candleW - 4} y={yS(v) + 3} opacity={0.75}>
                {Math.round(v).toLocaleString("en-IN")}
              </text>
            ))}
            <text x={xMin(lastS.t) + 6} y={yS(lastS.straddle) - 6} textAnchor="start" fontWeight={600}>
              {premium(lastS.straddle)}
            </text>
          </g>
        )}
        {hoverS && <circle cx={xMin(hoverS.t)} cy={yS(hoverS.straddle)} r={3.5} fill={VIOLET} stroke="var(--background)" pointerEvents="none" />}

        {/* crosshair */}
        {inPlot && hp !== null && (
          <g pointerEvents="none">
            <line x1={candleL} x2={right} y1={hover.y} y2={hover.y} stroke="var(--foreground)" strokeOpacity={0.4} />
            {hoverCandle && <line x1={xSlot(hoverCandle.t)} x2={xSlot(hoverCandle.t)} y1={TOP} y2={H - BOTTOM} stroke="var(--foreground)" strokeOpacity={0.3} />}
            <rect x={2} y={hover.y - 9} width={AXIS - 6} height={18} rx={3} fill="var(--foreground)" />
            <text x={AXIS - 6} y={hover.y + 3.5} fontSize={10.5} textAnchor="end" fill="var(--background)">
              {price(hp)}
            </text>
          </g>
        )}
      </svg>

      {inPlot && hp !== null && (
        <div
          className="pointer-events-none absolute z-10 w-64 rounded-md border bg-popover/95 p-2 text-xs shadow-md"
          style={{ left: Math.min(hover.x + 14, width - 270), top: Math.min(Math.max(hover.y - 10, 0), H - 170) }}
        >
          <div className="mb-1 font-medium tabular-nums">
            {price(hp)} <span className="text-muted-foreground">({pct(((hp - spot) / spot) * 100, 2)} from spot)</span>
          </div>
          {hoverCandle && (
            <div className="mb-1 tabular-nums text-muted-foreground">
              {hoverCandle.t} · O {price(hoverCandle.o)} H {price(hoverCandle.h)} L {price(hoverCandle.l)} C {price(hoverCandle.c)}
            </div>
          )}
          {hoverS && (
            <div className="mb-1 grid grid-cols-2 gap-x-2 border-b pb-1 tabular-nums">
              <span style={{ color: VIOLET }}>{hoverS.atm} straddle</span>
              <span style={{ color: VIOLET }} className="font-medium">
                {premium(hoverS.straddle)}
                {sOpen && hoverS !== sOpen && (
                  <span className="font-normal text-muted-foreground"> ({pct(((hoverS.straddle - sOpen.straddle) / sOpen.straddle) * 100, 1)})</span>
                )}
              </span>
              <span className="text-muted-foreground">CE / PE</span>
              <span>
                <span className="text-rose-400">{premium(hoverS.ce)}</span> / <span className="text-emerald-400">{premium(hoverS.pe)}</span>
              </span>
              <span className="text-muted-foreground">Spot at {hoverS.t}</span>
              <span>{price(hoverS.spot)}</span>
            </div>
          )}
          {nearestPt && (
            <div className="grid grid-cols-2 gap-x-2 tabular-nums">
              <span className="text-muted-foreground">At expiry</span>
              <span className={nearestPt.expiry >= 0 ? "text-emerald-400" : "text-rose-400"}>{inr(nearestPt.expiry)}</span>
              <span className="text-muted-foreground">T+0</span>
              <span className={nearestPt.now >= 0 ? "text-emerald-400" : "text-rose-400"}>{inr(nearestPt.now)}</span>
            </div>
          )}
          {nearestRow && (
            <div className="mt-1 grid grid-cols-2 gap-x-2 tabular-nums">
              <span className="text-muted-foreground">{nearestRow.strike} CE OI</span>
              <span className="text-rose-400">
                {contracts(nearestRow.ceOi)} ({nearestRow.ceChg >= 0 ? "+" : ""}
                {contracts(nearestRow.ceChg)})
              </span>
              <span className="text-muted-foreground">{nearestRow.strike} PE OI</span>
              <span className="text-emerald-400">
                {contracts(nearestRow.peOi)} ({nearestRow.peChg >= 0 ? "+" : ""}
                {contracts(nearestRow.peChg)})
              </span>
            </div>
          )}
          {nearLevels.map((l, i) => (
            <div key={i} className="mt-1 border-t pt-1">
              <span style={{ color: LEVEL_STYLE[l.kind].text }}>{l.label}</span>{" "}
              <span className="text-muted-foreground">{l.detail ?? price(l.price)}</span>
            </div>
          ))}
        </div>
      )}

    </div>
  );
}
