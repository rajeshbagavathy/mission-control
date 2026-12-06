import type { NextRequest } from "next/server";

import { addDays, istDate } from "@/lib/analytics/time";
import { handle } from "@/lib/server/http";
import { buildSlippage } from "@/lib/server/services/slippage";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const to = DATE.test(q.get("to") ?? "") ? q.get("to")! : istDate();
  const days = Number(q.get("days"));
  const from = DATE.test(q.get("from") ?? "") ? q.get("from")! : addDays(to, days >= 1 ? -(Math.floor(days) - 1) : -29);
  return handle(() =>
    buildSlippage({
      from,
      to,
      brokerIds: q.get("brokers")?.split(",").filter(Boolean),
      ticker: q.get("ticker"),
      force: q.get("force") === "1",
    }),
  );
}
