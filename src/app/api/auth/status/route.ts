import { cookies } from "next/headers";
import { connection, NextResponse } from "next/server";

import { SESSION_COOKIE, authSecret, readToken, type SessionPayload } from "@/lib/auth-cookie";
import { authConfigured } from "@/lib/server/app-auth";

export async function GET() {
  await connection();
  const jar = await cookies();
  const session = await readToken<SessionPayload>(jar.get(SESSION_COOKIE)?.value, authSecret());
  return NextResponse.json({ configured: authConfigured(), authenticated: session?.kind === "session" });
}
