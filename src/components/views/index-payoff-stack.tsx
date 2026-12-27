import type { ReactNode } from "react";

export interface IndexPayoffGroup {
  ticker: string;
  aliases: string[];
  brokerIds?: string[];
}

/** Stacks one payoff block per live index so Summary never hides an index behind a tab. */
export function IndexPayoffStack({
  groups,
  renderGroup,
}: {
  groups: IndexPayoffGroup[];
  renderGroup: (group: IndexPayoffGroup) => ReactNode;
}) {
  if (!groups.length) {
    return <p className="py-8 text-center text-sm text-muted-foreground">No index book yet today.</p>;
  }
  return (
    <div className="flex flex-col gap-4">
      {groups.map((group) => (
        <section key={group.ticker} aria-label={`${group.ticker} payoff`}>
          {renderGroup(group)}
        </section>
      ))}
    </div>
  );
}
