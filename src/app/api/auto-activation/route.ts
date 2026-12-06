import type { NextRequest } from "next/server";
import { z } from "zod";

import { getPortfolio } from "@/lib/server/algotest/client";
import { handle } from "@/lib/server/http";
import {
  autoActivationStatus,
  DEFAULT_HEDGE_RESERVE,
  removeAssignment,
  setAutoActivation,
  upsertAssignment,
} from "@/lib/server/services/auto-activation";
import { parsePortfolioId } from "@/lib/server/services/portfolio-activation";

const Ratios = z.record(z.string(), z.number().positive().max(4));

const Body = z.discriminatedUnion("enabled", [
  z.object({
    enabled: z.literal(false),
    /** When set, only that portfolio's queue is removed; otherwise all queues are cleared. */
    portfolio: z.string().min(1).optional(),
  }),
  z.object({
    enabled: z.literal(true),
    portfolio: z.string().min(1),
    brokerIds: z.array(z.string().min(1)).min(1),
    ratios: Ratios,
    hedgeReserve: z.number().int().min(0).max(30),
    /** When true, replace every queue with this one (Summary strip). Default: add/update this portfolio only. */
    replaceAll: z.boolean().optional(),
  }),
]);

function portfolioIdOf(input: string): string {
  const id = parsePortfolioId(input);
  if (!id) throw new Error("Paste an AlgoTest portfolio link like https://algotest.in/portfolio/edit/<id>.");
  return id;
}

/** `?portfolio=&brokers=a,b&ratio.<id>=0.5&reserve=9` previews the queue before it's turned on. */
export function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  return handle(async () => {
    const portfolio = p.get("portfolio");
    const brokerIds = (p.get("brokers") ?? "").split(",").filter(Boolean);
    const draft =
      portfolio && brokerIds.length
        ? {
            portfolioId: portfolioIdOf(portfolio),
            brokerIds,
            ratios: Ratios.parse(
              Object.fromEntries([...p].filter(([k]) => k.startsWith("ratio.")).map(([k, v]) => [k.slice("ratio.".length), Number(v)])),
            ),
            hedgeReserve: Number(p.get("reserve") ?? DEFAULT_HEDGE_RESERVE),
          }
        : undefined;
    return autoActivationStatus(draft);
  });
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = Body.parse(await req.json());
    if (!body.enabled) {
      removeAssignment(body.portfolio ? portfolioIdOf(body.portfolio) : undefined);
    } else {
      const portfolioId = portfolioIdOf(body.portfolio);
      const portfolio = await getPortfolio(portfolioId);
      const assignment = {
        portfolioId,
        portfolioName: portfolio.name,
        brokerIds: body.brokerIds,
        ratios: body.ratios,
        hedgeReserve: body.hedgeReserve,
      };
      if (body.replaceAll) setAutoActivation(assignment);
      else upsertAssignment(assignment, { resetCounters: true });
    }
    return autoActivationStatus();
  });
}
