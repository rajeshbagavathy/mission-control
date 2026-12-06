import { handle } from "@/lib/server/http";
import { riskReport } from "@/lib/server/services/risk";

export function GET() {
  return handle(() => riskReport());
}
