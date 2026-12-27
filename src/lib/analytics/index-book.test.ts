import { describe, expect, it } from "vitest";

import {
  HEDGE_INDEXES,
  accountIndex,
  extraHedgeTicker,
  groupAccountsByIndex,
  hedgeStrategyNamesFor,
  indexGroupsFromBook,
  isHedgeName,
  portfolioTickers,
  strikeStep,
} from "@/lib/analytics/index-book";

const today = "2026-12-26";

function exec(partial: { broker: string; ticker: string; name?: string; creation_ts?: string }) {
  return {
    broker: partial.broker,
    ticker: partial.ticker,
    name: partial.name ?? `${partial.ticker}_STRAT`,
    creation_ts: partial.creation_ts ?? `${today} 09:17:00`,
  };
}

describe("strikeStep", () => {
  it("uses 50 for Nifty, 100 for Bank Nifty and Sensex, and 25 for Midcap", () => {
    expect(strikeStep("NIFTY")).toBe(50);
    expect(strikeStep("BANKNIFTY")).toBe(100);
    expect(strikeStep("SENSEX")).toBe(100);
    expect(strikeStep("BANKEX")).toBe(100);
    expect(strikeStep("MIDCPNIFTY")).toBe(25);
  });
});

describe("hedge strategy names", () => {
  it("builds expiry and non-expiry names for each requested index", () => {
    expect(hedgeStrategyNamesFor(["BANKNIFTY"])).toEqual(["BANKNIFTY HEDGE EXPIRY", "BANKNIFTY HEDGE NON-EXPIRY"]);
    expect(hedgeStrategyNamesFor(["NIFTY", "MIDCPNIFTY"])).toEqual([
      "NIFTY HEDGE EXPIRY",
      "NIFTY HEDGE NON-EXPIRY",
      "MIDCPNIFTY HEDGE EXPIRY",
      "MIDCPNIFTY HEDGE NON-EXPIRY",
    ]);
  });

  it("checks every supported hedge index when none are requested", () => {
    expect(hedgeStrategyNamesFor()).toEqual(HEDGE_INDEXES.flatMap((t) => [`${t} HEDGE EXPIRY`, `${t} HEDGE NON-EXPIRY`]));
  });
});

describe("accountIndex", () => {
  it("reads the account index from today's non-hedge executions", () => {
    const book = accountIndex("saranya", [
      exec({ broker: "saranya", ticker: "BANKNIFTY" }),
      exec({ broker: "saranya", ticker: "BANKNIFTY", name: "BANKNIFTY HEDGE NON-EXPIRY" }),
      exec({ broker: "muthu", ticker: "NIFTY" }),
    ], today);
    expect(book).toEqual({ ticker: "BANKNIFTY", mixed: false, tickers: ["BANKNIFTY"] });
  });

  it("ignores hedge executions and other days", () => {
    const book = accountIndex("indra", [
      exec({ broker: "indra", ticker: "NIFTY", name: "NIFTY HEDGE EXPIRY" }),
      exec({ broker: "indra", ticker: "MIDCPNIFTY", creation_ts: "2026-12-25 09:17:00" }),
    ], today);
    expect(book).toEqual({ ticker: null, mixed: false, tickers: [] });
  });

  it("flags a mixed book instead of picking one index", () => {
    const book = accountIndex("muthu", [
      exec({ broker: "muthu", ticker: "NIFTY" }),
      exec({ broker: "muthu", ticker: "BANKNIFTY" }),
    ], today);
    expect(book.mixed).toBe(true);
    expect(book.tickers).toEqual(["NIFTY", "BANKNIFTY"]);
    expect(book.ticker).toBeNull();
  });
});

describe("groupAccountsByIndex", () => {
  it("makes one group per unique index and combines accounts that share an index", () => {
    const groups = groupAccountsByIndex(
      [
        { id: "muthu", alias: "Muthu" },
        { id: "saranya", alias: "Saranya" },
        { id: "indra", alias: "Indra" },
      ],
      [
        exec({ broker: "muthu", ticker: "NIFTY" }),
        exec({ broker: "saranya", ticker: "BANKNIFTY" }),
        exec({ broker: "indra", ticker: "BANKNIFTY" }),
      ],
      today,
    );
    expect(groups).toEqual([
      { ticker: "NIFTY", brokerIds: ["muthu"], aliases: ["Muthu"] },
      { ticker: "BANKNIFTY", brokerIds: ["saranya", "indra"], aliases: ["Saranya", "Indra"] },
    ]);
  });

  it("leaves an account with no book yet out of the index groups", () => {
    const groups = groupAccountsByIndex(
      [
        { id: "muthu", alias: "Muthu" },
        { id: "saranya", alias: "Saranya" },
      ],
      [exec({ broker: "muthu", ticker: "NIFTY" })],
      today,
    );
    expect(groups).toEqual([{ ticker: "NIFTY", brokerIds: ["muthu"], aliases: ["Muthu"] }]);
  });
});

describe("indexGroupsFromBook", () => {
  it("returns three groups when each account has a unique index", () => {
    const groups = indexGroupsFromBook(
      [
        exec({ broker: "muthu", ticker: "NIFTY" }),
        exec({ broker: "saranya", ticker: "BANKNIFTY" }),
        exec({ broker: "indra", ticker: "MIDCPNIFTY" }),
      ],
      today,
    );
    expect(groups.map((g) => g.ticker)).toEqual(["NIFTY", "BANKNIFTY", "MIDCPNIFTY"]);
  });
});

describe("extraHedgeTicker", () => {
  it("uses the account index and never falls back to Nifty", () => {
    expect(extraHedgeTicker("saranya", [exec({ broker: "saranya", ticker: "BANKNIFTY" })], today)).toBe("BANKNIFTY");
    expect(extraHedgeTicker("indra", [exec({ broker: "indra", ticker: "MIDCPNIFTY" })], today)).toBe("MIDCPNIFTY");
    expect(() => extraHedgeTicker("saranya", [], today)).toThrow(/index/i);
  });
});

describe("portfolioTickers", () => {
  it("returns the unique underlyings of a portfolio", () => {
    expect(portfolioTickers([{ underlying: "BANKNIFTY" }, { underlying: "BANKNIFTY" }, { underlying: "NIFTY" }])).toEqual([
      "NIFTY",
      "BANKNIFTY",
    ]);
  });
});

describe("isHedgeName", () => {
  it("treats hedge strategy names as hedges", () => {
    expect(isHedgeName("BANKNIFTY HEDGE EXPIRY")).toBe(true);
    expect(isHedgeName("N_1DTE_NV2")).toBe(false);
  });
});
