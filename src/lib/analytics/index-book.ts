/** Indexes this desk hedges. Order is the Summary / Payoff display order. */
export const HEDGE_INDEXES = ["NIFTY", "BANKNIFTY", "MIDCPNIFTY", "SENSEX"] as const;

export type HedgeIndex = (typeof HEDGE_INDEXES)[number];

const HEDGE_NAME = /\bhedge\b/i;

const STRIKE_STEP: Record<string, number> = {
  NIFTY: 50,
  FINNIFTY: 50,
  BANKNIFTY: 100,
  SENSEX: 100,
  BANKEX: 100,
  MIDCPNIFTY: 25,
};

export interface BookExecution {
  broker: string;
  ticker: string;
  name: string;
  creation_ts: string;
}

export interface AccountIndex {
  ticker: string | null;
  mixed: boolean;
  tickers: string[];
}

export interface IndexGroup {
  ticker: string;
  brokerIds: string[];
  aliases: string[];
}

export function isHedgeName(name: string): boolean {
  return HEDGE_NAME.test(name);
}

export function strikeStep(ticker: string): number {
  return STRIKE_STEP[ticker] ?? 50;
}

export function hedgeStrategyName(ticker: string, dte: number): string {
  return `${ticker} HEDGE ${dte === 0 ? "EXPIRY" : "NON-EXPIRY"}`;
}

/** Hedge strategy names to check. Empty / omitted tickers means every supported hedge index. */
export function hedgeStrategyNamesFor(tickers?: string[] | null): string[] {
  const list = uniqueTickers(tickers?.length ? tickers : [...HEDGE_INDEXES]);
  return list.flatMap((t) => [hedgeStrategyName(t, 0), hedgeStrategyName(t, 1)]);
}

export function portfolioTickers(strategies: { underlying: string }[]): string[] {
  return uniqueTickers(strategies.map((s) => s.underlying));
}

export function accountIndex(brokerId: string, executions: BookExecution[], today: string): AccountIndex {
  const tickers = uniqueTickers(
    executions
      .filter((e) => e.broker === brokerId && e.creation_ts.slice(0, 10) === today && !isHedgeName(e.name))
      .map((e) => e.ticker),
  );
  if (tickers.length === 1) return { ticker: tickers[0], mixed: false, tickers };
  if (tickers.length > 1) return { ticker: null, mixed: true, tickers };
  return { ticker: null, mixed: false, tickers: [] };
}

/** Index to hedge on this account. Throws rather than guessing Nifty. */
export function extraHedgeTicker(brokerId: string, executions: BookExecution[], today: string): string {
  const book = accountIndex(brokerId, executions, today);
  if (book.mixed) throw new Error(`account has more than one index today (${book.tickers.join(", ")})`);
  if (!book.ticker) throw new Error("account index is unknown, so the hedge strategy cannot be chosen");
  return book.ticker;
}

export function groupAccountsByIndex(
  accounts: { id: string; alias: string }[],
  executions: BookExecution[],
  today: string,
): IndexGroup[] {
  const byTicker = new Map<string, IndexGroup>();
  for (const account of accounts) {
    const book = accountIndex(account.id, executions, today);
    if (!book.ticker) continue;
    const group = byTicker.get(book.ticker) ?? { ticker: book.ticker, brokerIds: [], aliases: [] };
    group.brokerIds.push(account.id);
    group.aliases.push(account.alias);
    byTicker.set(book.ticker, group);
  }
  return sortGroups([...byTicker.values()]);
}

export function indexGroupsFromBook(executions: BookExecution[], today: string): { ticker: string; brokerIds: string[] }[] {
  const aliases = new Map<string, string>();
  for (const e of executions) {
    if (e.creation_ts.slice(0, 10) !== today || isHedgeName(e.name)) continue;
    if (!aliases.has(e.broker)) aliases.set(e.broker, e.broker);
  }
  return groupAccountsByIndex(
    [...aliases.entries()].map(([id, alias]) => ({ id, alias })),
    executions,
    today,
  ).map(({ ticker, brokerIds }) => ({ ticker, brokerIds }));
}

function uniqueTickers(tickers: string[]): string[] {
  return [...new Set(tickers.filter(Boolean))].sort(compareTickers);
}

function sortGroups(groups: IndexGroup[]): IndexGroup[] {
  return groups.sort((a, b) => compareTickers(a.ticker, b.ticker));
}

function compareTickers(a: string, b: string): number {
  const ia = HEDGE_INDEXES.indexOf(a as HedgeIndex);
  const ib = HEDGE_INDEXES.indexOf(b as HedgeIndex);
  if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  return a.localeCompare(b);
}
