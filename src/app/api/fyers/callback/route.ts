import type { NextRequest } from "next/server";

import { exchangeAuthCode } from "@/lib/server/fyers/auth";

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("auth_code");
  const target = new URL("/settings", req.nextUrl.origin);
  if (!code) {
    target.searchParams.set("fyers", "missing_code");
  } else {
    try {
      await exchangeAuthCode(code);
      target.searchParams.set("fyers", "connected");
    } catch (err) {
      target.searchParams.set("fyers", err instanceof Error ? err.message.slice(0, 200) : "failed");
    }
  }
  return Response.redirect(target, 302);
}
