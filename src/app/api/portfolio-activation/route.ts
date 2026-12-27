import type { NextRequest } from "next/server";
import { z } from "zod";

import { handle } from "@/lib/server/http";
import { followActivation } from "@/lib/server/services/auto-activation";
import { portfolioTickers } from "@/lib/analytics/index-book";
import { hedgeStrategiesNotReady, hedgeStrategyChecks } from "@/lib/server/services/hedge-planner";
import {
  activatePortfolio,
  activationRuns,
  parsePortfolioId,
  previewActivation,
} from "@/lib/server/services/portfolio-activation";

const Ratios = z.record(z.string(), z.number().positive().max(4));

const Activate = z.object({
  portfolio: z.string().min(1),
  brokerIds: z.array(z.string().min(1)).min(1),
  strategyIds: z.array(z.string().min(1)).min(1).optional(),
  ratios: Ratios.optional(),
});

function portfolioIdOf(input: string): string {
  const id = parsePortfolioId(input);
  if (!id) throw new Error("Paste an AlgoTest portfolio link like https://algotest.in/portfolio/edit/<id>.");
  return id;
}

/** `?ratio.<brokerId>=0.5` query params -> per-account ratio overrides. */
function ratiosOf(params: URLSearchParams): Record<string, number> {
  return Ratios.parse(
    Object.fromEntries([...params].filter(([k]) => k.startsWith("ratio.")).map(([k, v]) => [k.slice("ratio.".length), Number(v)])),
  );
}

export function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const input = params.get("portfolio");
  return handle(async () => {
    const preview = input ? await previewActivation(portfolioIdOf(input), ratiosOf(params)) : null;
    let hedgeStrategiesMissing: string[] = [];
    try {
      const tickers = preview ? portfolioTickers(preview.strategies) : null;
      hedgeStrategiesMissing = hedgeStrategiesNotReady(await hedgeStrategyChecks(tickers));
    } catch (err) {
      hedgeStrategiesMissing = [err instanceof Error ? err.message : String(err)];
    }
    return {
      preview,
      runs: activationRuns(),
      hedgeStrategiesMissing,
    };
  });
}

export async function POST(req: Request) {
  return handle(async () => {
    const body = Activate.parse(await req.json());
    const run = await activatePortfolio(portfolioIdOf(body.portfolio), body.brokerIds, body.strategyIds, body.ratios);
    // Always arm auto-activate for this portfolio→accounts after Activate (pending strategies + multi-portfolio).
    followActivation(run);
    return { run };
  });
}
