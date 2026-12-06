import { z } from "zod";

import { handle } from "@/lib/server/http";
import { acknowledgeCarryovers, runReconciliation } from "@/lib/server/services/reconcile";

const Body = z.object({ brokerId: z.string().min(1), keys: z.array(z.string().min(1)).min(1) });

/** "I've squared these off" for carry-overs the app can't check at the broker; hidden for the rest of the day. */
export async function POST(req: Request) {
  return handle(async () => {
    const { brokerId, keys } = Body.parse(await req.json());
    acknowledgeCarryovers(brokerId, keys);
    await runReconciliation();
    return { ok: true };
  });
}
