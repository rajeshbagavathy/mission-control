import { describe, expect, it } from "vitest";

import { hedgeStrategiesNotReady, type HedgeCheck } from "@/lib/analytics/hedge-ready";

describe("hedgeStrategiesNotReady", () => {
  it("blocks activation when a Bank Nifty hedge is missing or unsaved", () => {
    const checks: HedgeCheck[] = [
      { name: "BANKNIFTY HEDGE EXPIRY", found: true, configSaved: true },
      { name: "BANKNIFTY HEDGE NON-EXPIRY", found: false, configSaved: null },
    ];
    expect(hedgeStrategiesNotReady(checks)).toEqual(["BANKNIFTY HEDGE NON-EXPIRY (not found)"]);
  });

  it("does not require Nifty hedges when only Midcap is being activated", () => {
    const checks: HedgeCheck[] = [
      { name: "MIDCPNIFTY HEDGE EXPIRY", found: true, configSaved: true },
      { name: "MIDCPNIFTY HEDGE NON-EXPIRY", found: true, configSaved: true },
    ];
    expect(hedgeStrategiesNotReady(checks)).toEqual([]);
  });

  it("reports an unsaved execution config", () => {
    expect(
      hedgeStrategiesNotReady([{ name: "MIDCPNIFTY HEDGE EXPIRY", found: true, configSaved: false }]),
    ).toEqual(["MIDCPNIFTY HEDGE EXPIRY (execution config not saved)"]);
  });
});
