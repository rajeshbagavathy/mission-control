import { z } from "zod";

import { handle } from "@/lib/server/http";
import { hedgeOverview, hedgeStrategyChecks, placeExtraHedge } from "@/lib/server/services/hedge-planner";
import { getSettings } from "@/lib/server/services/settings";

export function GET() {
  return handle(async () => {
    const [overview, strategies] = await Promise.all([hedgeOverview(), hedgeStrategyChecks()]);
    return { ...overview, strategies, autoEarlyClose: getSettings().autoEarlyClose };
  });
}

const Extra = z.object({
  brokerId: z.string().min(1),
  lots: z.number().int().positive().max(100),
  entry: z.string().regex(/^\d{2}:\d{2}$/),
});

/** Operator override: one extra hedge batch past the per-account strategy/credit caps. */
export function POST(req: Request) {
  return handle(async () => {
    const { brokerId, lots, entry } = Extra.parse(await req.json());
    return placeExtraHedge(brokerId, lots, entry);
  });
}
