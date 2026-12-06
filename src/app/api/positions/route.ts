import { handle } from "@/lib/server/http";
import { positionsReport } from "@/lib/server/services/reconcile";

/** Broker F&O positions vs the legs AlgoTest holds open, per account with a broker API. */
export function GET() {
  return handle(positionsReport);
}
