import type { NextRequest } from "next/server";

import { handle } from "@/lib/server/http";
import { marketMap } from "@/lib/server/services/market-map";

export function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  return handle(() =>
    marketMap({
      ticker: q.get("ticker") ?? "NIFTY",
      brokerIds: q.get("brokers")?.split(",").filter(Boolean) ?? null,
      at: /^\d{2}:\d{2}$/.test(q.get("at") ?? "") ? q.get("at") : null,
      expiryMs: Number(q.get("expiry")) || null,
    }),
  );
}
