import { handle } from "@/lib/server/http";
import { buildOverview } from "@/lib/server/services/overview";

export function GET() {
  return handle(buildOverview);
}
