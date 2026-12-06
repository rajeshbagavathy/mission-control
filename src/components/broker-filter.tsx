"use client";

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { BROKER_COLORS } from "@/lib/format";

/** Multi-select of brokers; an empty selection means "all". */
export function BrokerFilter({
  brokers,
  value,
  onChange,
}: {
  brokers: { id: string; alias: string }[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <ToggleGroup type="multiple" variant="outline" size="sm" spacing={0} value={value} onValueChange={onChange}>
      {brokers.map((b, i) => (
        <ToggleGroupItem key={b.id} value={b.id} className="gap-1.5 px-2.5">
          <span className="size-2 rounded-full" style={{ background: BROKER_COLORS[i % BROKER_COLORS.length] }} />
          {b.alias}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
