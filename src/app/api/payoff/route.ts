import type { NextRequest } from "next/server";

import { handle } from "@/lib/server/http";
import { buildPayoff } from "@/lib/server/services/payoff";

export function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  return handle(() =>
    buildPayoff({
      ticker: q.get("ticker"),
      brokerIds: q.get("brokers")?.split(",").filter(Boolean) ?? null,
      at: /^\d{2}:\d{2}$/.test(q.get("at") ?? "") ? q.get("at") : null,
      rangePct: Number(q.get("range")) || 3,
    }),
  );
}
