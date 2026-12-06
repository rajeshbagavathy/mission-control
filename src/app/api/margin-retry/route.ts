import type { NextRequest } from "next/server";

import { istDate } from "@/lib/analytics/time";
import { handle } from "@/lib/server/http";
import { MARGIN_BUFFER, scanMarginIncidents } from "@/lib/server/services/margin-retry";
import { getSettings } from "@/lib/server/services/settings";

export function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("date");
  const date = q && /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : istDate();
  const force = req.nextUrl.searchParams.get("force") === "1";
  return handle(async () => {
    const { scannedAt, incidents } = await scanMarginIncidents(date, force);
    return {
      date,
      autoRetry: getSettings().autoMarginRetry,
      buffer: MARGIN_BUFFER,
      scannedAt,
      incidents: Object.values(incidents).sort((a, b) => a.rejectedAt.localeCompare(b.rejectedAt)),
    };
  });
}
