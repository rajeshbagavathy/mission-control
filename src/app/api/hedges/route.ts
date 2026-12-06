import { handle } from "@/lib/server/http";
import { hedgeOverview, hedgeStrategyChecks } from "@/lib/server/services/hedge-planner";
import { getSettings } from "@/lib/server/services/settings";

export function GET() {
  return handle(async () => {
    const [overview, strategies] = await Promise.all([hedgeOverview(), hedgeStrategyChecks()]);
    return { ...overview, strategies, autoEarlyClose: getSettings().autoEarlyClose };
  });
}
