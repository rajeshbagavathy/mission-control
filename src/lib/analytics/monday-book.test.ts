import { describe, expect, it } from "vitest";

import { hedgeStrategiesNotReady } from "@/lib/analytics/hedge-ready";
import {
  accountIndex,
  extraHedgeTicker,
  groupAccountsByIndex,
  hedgeStrategyNamesFor,
  portfolioTickers,
  strikeStep,
} from "@/lib/analytics/index-book";

const monday = "2026-12-28";

const accounts = [
  { id: "muthu", alias: "Muthu-5paisa-xts" },
  { id: "saranya", alias: "Saranya - firststock" },
  { id: "indra", alias: "Indra - firststock" },
];

/** Mock of Monday's live book: one index per account, plus the hedges those accounts may need. */
const mondayBook = [
  {
    broker: "muthu",
    ticker: "NIFTY",
    name: "N_1DTE_NV1_bf69550dabc8_dte1_cas20260801_0917",
    creation_ts: "2026-12-28 09:17:00",
  },
  {
    broker: "saranya",
    ticker: "BANKNIFTY",
    name: "BN_1DTE_NV1_51d940e05a8f_dte1_0917",
    creation_ts: "2026-12-28 09:17:00",
  },
  {
    broker: "indra",
    ticker: "MIDCPNIFTY",
    name: "f62212abb3e4",
    creation_ts: "2026-12-28 09:17:00",
  },
  {
    broker: "muthu",
    ticker: "NIFTY",
    name: "NIFTY HEDGE NON-EXPIRY",
    creation_ts: "2026-12-28 09:10:00",
  },
  {
    broker: "saranya",
    ticker: "BANKNIFTY",
    name: "BANKNIFTY HEDGE NON-EXPIRY",
    creation_ts: "2026-12-28 09:10:00",
  },
  {
    broker: "indra",
    ticker: "MIDCPNIFTY",
    name: "MIDCPNIFTY HEDGE NON-EXPIRY",
    creation_ts: "2026-12-28 09:10:00",
  },
];

describe("Monday mock book: Muthu Nifty, Saranya Bank Nifty, Indra Midcap", () => {
  it("reads one index per account and ignores that account's hedge rows", () => {
    expect(accountIndex("muthu", mondayBook, monday)).toEqual({ ticker: "NIFTY", mixed: false, tickers: ["NIFTY"] });
    expect(accountIndex("saranya", mondayBook, monday)).toEqual({ ticker: "BANKNIFTY", mixed: false, tickers: ["BANKNIFTY"] });
    expect(accountIndex("indra", mondayBook, monday)).toEqual({ ticker: "MIDCPNIFTY", mixed: false, tickers: ["MIDCPNIFTY"] });
  });

  it("groups Summary into three stacked indexes, one account each", () => {
    expect(groupAccountsByIndex(accounts, mondayBook, monday)).toEqual([
      { ticker: "NIFTY", brokerIds: ["muthu"], aliases: ["Muthu-5paisa-xts"] },
      { ticker: "BANKNIFTY", brokerIds: ["saranya"], aliases: ["Saranya - firststock"] },
      { ticker: "MIDCPNIFTY", brokerIds: ["indra"], aliases: ["Indra - firststock"] },
    ]);
  });

  it("chooses the hedge underlying from the account book, never a Nifty fallback", () => {
    expect(extraHedgeTicker("muthu", mondayBook, monday)).toBe("NIFTY");
    expect(extraHedgeTicker("saranya", mondayBook, monday)).toBe("BANKNIFTY");
    expect(extraHedgeTicker("indra", mondayBook, monday)).toBe("MIDCPNIFTY");
  });

  it("checks only the hedge pair for the portfolio being activated", () => {
    expect(hedgeStrategyNamesFor(portfolioTickers([{ underlying: "NIFTY" }, { underlying: "NIFTY" }]))).toEqual([
      "NIFTY HEDGE EXPIRY",
      "NIFTY HEDGE NON-EXPIRY",
    ]);
    expect(hedgeStrategyNamesFor(portfolioTickers([{ underlying: "BANKNIFTY" }]))).toEqual([
      "BANKNIFTY HEDGE EXPIRY",
      "BANKNIFTY HEDGE NON-EXPIRY",
    ]);
    expect(hedgeStrategyNamesFor(portfolioTickers([{ underlying: "MIDCPNIFTY" }]))).toEqual([
      "MIDCPNIFTY HEDGE EXPIRY",
      "MIDCPNIFTY HEDGE NON-EXPIRY",
    ]);
  });

  it("lets activation proceed when that index's hedges are saved", () => {
    expect(
      hedgeStrategiesNotReady([
        { name: "MIDCPNIFTY HEDGE EXPIRY", found: true, configSaved: true },
        { name: "MIDCPNIFTY HEDGE NON-EXPIRY", found: true, configSaved: true },
      ]),
    ).toEqual([]);
  });

  it("rounds hedge strikes with each index's own step", () => {
    const round = (spot: number, offset: number, ticker: string) => {
      const step = strikeStep(ticker);
      return Math.round((spot * offset) / step) * step;
    };
    expect(round(26200, 1.03, "NIFTY")).toBe(27000);
    expect(round(59000, 1.03, "BANKNIFTY")).toBe(60800);
    expect(round(13200, 1.03, "MIDCPNIFTY")).toBe(13600);
  });

  it("still groups Summary when overview rows carry entryTime as the timestamp", () => {
    const overviewRows = mondayBook.map((e) => ({
      broker: e.broker,
      ticker: e.ticker,
      name: e.name,
      creation_ts: e.creation_ts,
    }));
    expect(groupAccountsByIndex(accounts, overviewRows, monday).map((g) => g.ticker)).toEqual([
      "NIFTY",
      "BANKNIFTY",
      "MIDCPNIFTY",
    ]);
  });
});
