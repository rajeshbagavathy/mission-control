import { z } from "zod";

import { exchangeAuthCode, extractAuthCode, fyersStatus } from "@/lib/server/fyers/auth";
import { handle } from "@/lib/server/http";

const Body = z.object({ input: z.string().min(4) });

/** Manual flow: paste the URL Fyers redirected to (or the bare auth_code). */
export async function POST(req: Request) {
  return handle(async () => {
    const { input } = Body.parse(await req.json());
    await exchangeAuthCode(extractAuthCode(input));
    return fyersStatus();
  });
}
