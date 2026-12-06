import type { NextRequest } from "next/server";
import { z } from "zod";

import { getBrokers } from "@/lib/server/algotest/client";
import { latestBacktestDate } from "@/lib/server/algotest/prices";
import { handle } from "@/lib/server/http";
import { getReport, listReports, startComparison } from "@/lib/server/services/backtest-compare";
import { parsePortfolioId } from "@/lib/server/services/portfolio-activation";

const Start = z.object({
  portfolio: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  broker: z.string().min(1).default("all"),
});

/** `?id=` -> one report; otherwise saved reports plus what the form needs. */
export function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  return handle(async () => {
    if (id) {
      const report = getReport(id);
      if (!report) throw new Error("Report not found");
      return { report };
    }
    const [brokers, latestDate] = await Promise.all([getBrokers(), latestBacktestDate().catch(() => null)]);
    return {
      reports: listReports(),
      latestDate,
      brokers: brokers.map((b) => ({ id: b._id, alias: b.alias })),
    };
  });
}

/** Runs a fresh AlgoTest backtest of the portfolio for the date and compares it with live trades. */
export async function POST(req: Request) {
  return handle(async () => {
    const body = Start.parse(await req.json());
    const portfolioId = parsePortfolioId(body.portfolio);
    if (!portfolioId) throw new Error("Paste an AlgoTest portfolio link like https://algotest.in/portfolio/edit/<id>.");
    return { report: await startComparison(portfolioId, body.date, body.broker) };
  });
}
