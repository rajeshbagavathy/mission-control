import { describe, expect, it } from "vitest";

import { captureBarLabel, capturedMin } from "@/lib/server/services/early-close";

describe("early close capture bar", () => {
  it("uses 60% on a non-expiry day and 80% on expiry or unknown days", () => {
    expect(capturedMin(false)).toBe(0.6);
    expect(capturedMin(true)).toBe(0.8);
    expect(capturedMin(null)).toBe(0.8);
  });

  it("labels the day's bar for the journal and Hedges page", () => {
    expect(captureBarLabel(false)).toBe("non-expiry day, 60% bar");
    expect(captureBarLabel(true)).toBe("expiry day, 80% bar");
  });
});
