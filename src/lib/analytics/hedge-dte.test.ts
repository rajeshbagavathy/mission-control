import { describe, expect, it } from "vitest";

import { hedgeDte, hedgeStrategyFor, indexExpiresOn } from "@/lib/analytics/hedge-dte";

const monday = "2026-12-28";
const tuesday = "2026-12-29";

describe("indexExpiresOn", () => {
  it("treats Monday 28 Dec 2026 as a non-expiry day for Nifty, Bank Nifty and Midcap", () => {
    expect(indexExpiresOn("NIFTY", monday)).toBe(false);
    expect(indexExpiresOn("BANKNIFTY", monday)).toBe(false);
    expect(indexExpiresOn("MIDCPNIFTY", monday)).toBe(false);
  });

  it("treats Tuesday 29 Dec 2026 as expiry day for Nifty, Bank Nifty and Midcap", () => {
    expect(indexExpiresOn("NIFTY", tuesday)).toBe(true);
    expect(indexExpiresOn("BANKNIFTY", tuesday)).toBe(true);
    expect(indexExpiresOn("MIDCPNIFTY", tuesday)).toBe(true);
    expect(indexExpiresOn("SENSEX", tuesday)).toBe(false);
  });

  it("does not treat a mid-month Tuesday as Bank Nifty or Midcap expiry", () => {
    expect(indexExpiresOn("NIFTY", "2026-12-22")).toBe(true);
    expect(indexExpiresOn("BANKNIFTY", "2026-12-22")).toBe(false);
    expect(indexExpiresOn("MIDCPNIFTY", "2026-12-22")).toBe(false);
  });
});

describe("hedgeDte", () => {
  it("reads dte from Nifty and Bank Nifty strategy names", () => {
    expect(hedgeDte({ ticker: "NIFTY", name: "N_1DTE_NV1_bf69550dabc8_dte1_cas20260801_0917", today: monday })).toBe(1);
    expect(hedgeDte({ ticker: "BANKNIFTY", name: "BN_1DTE_NV1_51d940e05a8f_dte1_0917", today: monday })).toBe(1);
    expect(hedgeDte({ ticker: "NIFTY", name: "N_NV1_36c47c49b151_dte0_cas20260801_0917", today: tuesday })).toBe(0);
  });

  it("uses the Midcap calendar when the strategy name has no dte and legs are not listed yet", () => {
    expect(hedgeDte({ ticker: "MIDCPNIFTY", name: "f62212abb3e4", today: monday })).toBe(1);
    expect(hedgeDte({ ticker: "MIDCPNIFTY", name: "f62212abb3e4", today: tuesday })).toBe(0);
  });

  it("prefers a listed leg expiry over the calendar", () => {
    expect(
      hedgeDte({
        ticker: "MIDCPNIFTY",
        name: "f62212abb3e4",
        expiryDates: ["2026-12-29 15:30:00"],
        today: monday,
      }),
    ).toBe(1);
    expect(
      hedgeDte({
        ticker: "MIDCPNIFTY",
        name: "f62212abb3e4",
        expiryDates: ["2026-12-29 15:30:00"],
        today: tuesday,
      }),
    ).toBe(0);
  });
});

describe("hedgeStrategyFor", () => {
  it("picks the Monday non-expiry hedge for each live index", () => {
    expect(hedgeStrategyFor({ ticker: "NIFTY", name: "N_1DTE_NV1_bf69550dabc8_dte1_cas20260801_0917", today: monday })).toBe(
      "NIFTY HEDGE NON-EXPIRY",
    );
    expect(hedgeStrategyFor({ ticker: "BANKNIFTY", name: "BN_1DTE_NV1_51d940e05a8f_dte1_0917", today: monday })).toBe(
      "BANKNIFTY HEDGE NON-EXPIRY",
    );
    expect(hedgeStrategyFor({ ticker: "MIDCPNIFTY", name: "f62212abb3e4", today: monday })).toBe("MIDCPNIFTY HEDGE NON-EXPIRY");
  });

  it("picks the Tuesday expiry hedge for Midcap even when the name has no dte", () => {
    expect(hedgeStrategyFor({ ticker: "MIDCPNIFTY", name: "f62212abb3e4", today: tuesday })).toBe("MIDCPNIFTY HEDGE EXPIRY");
  });
});
