import { z } from "zod";

import { getExecutionInfo } from "@/lib/server/algotest/client";
import { handle } from "@/lib/server/http";
import { hedgeLotCutGate } from "@/lib/server/services/hedge-planner";
import { executeRetry } from "@/lib/server/services/retry-execution";

const Retry = z.object({
  executionId: z.string().min(1),
  lots: z.number().int().positive(),
});

/** Re-activates the strategy behind a rejected execution on the same broker with `lots`. */
export async function POST(req: Request) {
  return handle(async () => {
    const { executionId, lots } = Retry.parse(await req.json());
    const info = await getExecutionInfo(executionId);
    const previous =
      info.config?.ExecutionConfig?.LotMultiplier ??
      Math.max(1, Math.round((info.legs[0]?.quantity ?? 0) / (info.legs[0]?.lot_size || 1)));
    if (lots < previous) {
      const gate = await hedgeLotCutGate(info.broker);
      if (!gate.allowLotCut) {
        throw new Error(`${gate.reason} — place hedge buy orders before reducing lot size (${previous} → ${lots}).`);
      }
    }
    const { previousMultiplier } = await executeRetry(info, lots);
    console.log(`[margin-retry] manual retry ${info.name} on ${info.broker_type}: ${lots} lots (Multiplier restored to ${previousMultiplier})`);
    return { ok: true, strategy: info.name, lots, previousMultiplier };
  });
}
