"use client";

import type { ReactNode } from "react";

interface TipItem {
  dataKey?: string | number | ((obj: unknown) => unknown);
  name?: string | number;
  value?: number | string | (number | string)[];
  color?: string;
  stroke?: string;
  fill?: string;
}

/** Compact tooltip for recharts: one row per series, values run through `format`. */
export function ChartTip({
  active,
  payload,
  label,
  format,
  labelFormat,
  names,
  footer,
}: {
  active?: boolean;
  payload?: readonly TipItem[];
  label?: ReactNode;
  format: (v: number) => ReactNode;
  labelFormat?: (label: ReactNode) => ReactNode;
  names?: Record<string, string>;
  footer?: (items: readonly TipItem[]) => ReactNode;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="min-w-40 rounded-md border bg-popover px-3 py-2 text-xs shadow-md">
      <div className="mb-1 font-medium">{labelFormat ? labelFormat(label) : label}</div>
      {payload.map((p) => {
        const key = String(p.dataKey ?? p.name);
        return (
          <div key={key} className="flex items-center justify-between gap-4">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <span className="size-2 rounded-full" style={{ background: p.color ?? p.stroke ?? p.fill }} />
              {names?.[key] ?? p.name}
            </span>
            <span className="font-mono tabular-nums">{typeof p.value === "number" ? format(p.value) : String(p.value)}</span>
          </div>
        );
      })}
      {footer?.(payload)}
    </div>
  );
}
