"use client";

import type { EChartsOption } from "echarts";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";

import { inr, inrCompact, pct } from "@/lib/format";
import type { PayoffResponse } from "@/lib/server/services/payoff";
import { cn } from "@/lib/utils";

const ReactECharts = dynamic(() => import("echarts-for-react"), { ssr: false });

const GREEN = "rgb(16, 185, 129)";
const RED = "rgb(244, 63, 94)";

function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function useChartTheme() {
  const [theme, setTheme] = useState({
    fg: "#e5e5e5",
    muted: "#a3a3a3",
    tipBg: "#1a1a1a",
    tipBorder: "#333",
    chart2: "#e8b84a",
  });

  useEffect(() => {
    const read = () =>
      setTheme({
        fg: cssVar("--foreground", "#e5e5e5"),
        muted: cssVar("--muted-foreground", "#a3a3a3"),
        tipBg: cssVar("--card", "#1a1a1a"),
        tipBorder: cssVar("--border", "#333"),
        chart2: cssVar("--chart-2", "#e8b84a"),
      });
    read();
    const mo = new MutationObserver(read);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
    return () => mo.disconnect();
  }, []);

  return theme;
}

export function PayoffChart({ data, className }: { data: PayoffResponse; className?: string }) {
  const p = data.payoff!;
  const spot = data.spot!;
  const theme = useChartTheme();

  const option = useMemo<EChartsOption>(() => {
    const spots = p.points.map((x) => x.spot);
    const expiry = p.points.map((x) => x.expiry);
    const now = p.points.map((x) => x.now);
    const max = Math.max(...expiry, 0);
    const min = Math.min(...expiry, 0);
    const span = max - min || 1;
    const zeroOffset = max <= 0 ? 0 : min >= 0 ? 1 : max / span;

    const markLine = {
      symbol: "none" as const,
      silent: true,
      animation: false,
      data: [
        {
          yAxis: 0,
          lineStyle: { color: theme.muted, type: "solid" as const, width: 1, opacity: 0.7 },
          label: { show: false },
        },
        {
          xAxis: spot,
          lineStyle: { color: theme.chart2, type: "dashed" as const, width: 1.5 },
          label: {
            formatter: `Spot ${Math.round(spot)}`,
            color: theme.fg,
            fontSize: 11,
            position: "insideEndTop" as const,
          },
        },
        ...p.breakevens.map((b) => ({
          xAxis: b,
          lineStyle: { color: theme.muted, type: "dashed" as const, width: 1, opacity: 0.55 },
          label: {
            formatter: `BE ${Math.round(b)}`,
            color: theme.muted,
            fontSize: 10,
            position: "insideEndBottom" as const,
          },
        })),
      ],
    };

    return {
      animation: false,
      backgroundColor: "transparent",
      grid: { left: 64, right: 28, top: 36, bottom: 56 },
      legend: {
        top: 4,
        right: 28,
        textStyle: { color: theme.muted, fontSize: 11 },
        data: ["At expiry", "T+0 (today)"],
      },
      tooltip: {
        trigger: "axis",
        axisPointer: {
          type: "cross",
          crossStyle: { color: theme.muted },
          lineStyle: { color: theme.muted, type: "dashed" },
          label: {
            backgroundColor: theme.tipBg,
            borderColor: theme.tipBorder,
            color: theme.fg,
          },
        },
        backgroundColor: theme.tipBg,
        borderColor: theme.tipBorder,
        textStyle: { color: theme.fg, fontSize: 12 },
        formatter: (raw) => {
          type Tip = { axisValue?: string | number; color?: unknown; seriesName?: string; value?: number | (number | string)[] };
          const items = (Array.isArray(raw) ? raw : [raw]) as Tip[];
          const x = Number(items[0]?.axisValue);
          if (!Number.isFinite(x)) return "";
          const delta = pct(((x - spot) / spot) * 100, 2);
          const rows = items
            .map((it) => {
              const color = typeof it.color === "string" ? it.color : theme.chart2;
              const name = it.seriesName ?? "";
              const val = Array.isArray(it.value) ? Number(it.value[1]) : Number(it.value);
              return `<div style="display:flex;justify-content:space-between;gap:24px;margin-top:4px">
                <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:6px"></span>${name}</span>
                <span style="font-variant-numeric:tabular-nums;font-weight:600">${inr(val)}</span>
              </div>`;
            })
            .join("");
          return `<div style="font-weight:600;margin-bottom:2px">${Math.round(x)} <span style="color:${theme.muted};font-weight:400">(${delta})</span></div>${rows}`;
        },
      },
      dataZoom: [
        { type: "inside", xAxisIndex: 0, filterMode: "none", zoomOnMouseWheel: true, moveOnMouseMove: true },
        {
          type: "slider",
          xAxisIndex: 0,
          height: 18,
          bottom: 8,
          borderColor: "transparent",
          backgroundColor: "rgba(128,128,128,0.12)",
          fillerColor: "rgba(232,184,74,0.25)",
          handleStyle: { color: theme.chart2 },
          textStyle: { color: theme.muted, fontSize: 10 },
          dataBackground: {
            lineStyle: { color: theme.muted, opacity: 0.4 },
            areaStyle: { color: theme.muted, opacity: 0.12 },
          },
          labelFormatter: (v: number | string) => Math.round(Number(v)).toString(),
        },
      ],
      xAxis: {
        type: "value",
        min: "dataMin",
        max: "dataMax",
        axisLabel: {
          color: theme.muted,
          fontSize: 11,
          formatter: (v: number) => Math.round(v).toString(),
        },
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
        axisPointer: {
          label: {
            formatter: (p) => {
              const v = Number(p.value);
              return `${Math.round(v)} (${pct(((v - spot) / spot) * 100, 2)})`;
            },
          },
        },
      },
      yAxis: {
        type: "value",
        scale: true,
        axisLabel: {
          color: theme.muted,
          fontSize: 11,
          formatter: (v: number) => inrCompact(v),
        },
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: {
          lineStyle: { color: "rgba(128,128,128,0.25)", type: "dashed" },
        },
        axisPointer: {
          label: { formatter: (p) => inrCompact(Number(p.value)) },
        },
      },
      series: [
        {
          name: "At expiry",
          type: "line",
          showSymbol: false,
          sampling: "lttb",
          data: spots.map((s, i) => [s, expiry[i]]),
          lineStyle: {
            width: 2,
            color: {
              type: "linear",
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: GREEN },
                { offset: zeroOffset, color: GREEN },
                { offset: zeroOffset, color: RED },
                { offset: 1, color: RED },
              ],
            },
          },
          areaStyle: {
            color: {
              type: "linear",
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: "rgba(16, 185, 129, 0.35)" },
                { offset: zeroOffset, color: "rgba(16, 185, 129, 0.05)" },
                { offset: zeroOffset, color: "rgba(244, 63, 94, 0.05)" },
                { offset: 1, color: "rgba(244, 63, 94, 0.35)" },
              ],
            },
          },
          markLine,
          emphasis: { disabled: true },
        },
        {
          name: "T+0 (today)",
          type: "line",
          showSymbol: false,
          sampling: "lttb",
          data: spots.map((s, i) => [s, now[i]]),
          lineStyle: { width: 2, color: theme.chart2 },
          emphasis: { focus: "series" },
        },
      ],
    };
  }, [p, spot, theme]);

  return (
    <div className={cn("h-96 w-full", className)}>
      <ReactECharts option={option} style={{ height: "100%", width: "100%" }} opts={{ renderer: "canvas" }} notMerge lazyUpdate />
    </div>
  );
}
