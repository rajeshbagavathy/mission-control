import { z } from "zod";

import { signInAlgoBrokers } from "@/lib/server/algotest/broker-login";
import { handle } from "@/lib/server/http";

const Body = z.object({
  /** Limit to these AlgoTest broker ids. Omit to sign in every Firstock and 5paisa XTS account. */
  brokerIds: z.array(z.string().min(1)).optional(),
});

/** Manual AlgoTest "My Brokers" login for Firstock and 5paisa XTS. */
export async function POST(req: Request) {
  return handle(async () => {
    const body = Body.parse(await req.json().catch(() => ({})));
    const results = await signInAlgoBrokers(body.brokerIds);
    return { results };
  });
}
