import { cookies } from "next/headers";
import { connection, NextResponse } from "next/server";

import { PENDING_COOKIE, authSecret, readToken, type PendingPayload } from "@/lib/auth-cookie";
import { locked, noteFailure, noteSuccess, saveLogin, startSession, totpOk } from "@/lib/server/app-auth";

function clientIp(request: Request): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
}

export async function POST(request: Request) {
  await connection();
  const ip = clientIp(request);
  if (locked(ip)) return NextResponse.json({ error: "Too many tries. Wait 15 minutes." }, { status: 429 });
  const jar = await cookies();
  const pending = await readToken<PendingPayload>(jar.get(PENDING_COOKIE)?.value, authSecret());
  const body = (await request.json().catch(() => ({}))) as { code?: string };
  const code = String(body.code ?? "");
  if (!pending) return NextResponse.json({ error: "That step expired. Start again." }, { status: 401 });
  const secret = pending.kind === "setup" ? pending.totpSecret : undefined;
  if (!totpOk(code, secret)) {
    noteFailure(ip);
    return NextResponse.json({ error: "That code is not right." }, { status: 401 });
  }
  if (pending.kind === "setup") saveLogin({ salt: pending.salt, hash: pending.hash }, pending.totpSecret);
  noteSuccess(ip);
  await startSession();
  return NextResponse.json({ ok: true });
}
