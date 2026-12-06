import { connection, NextResponse } from "next/server";

import { authSecret } from "@/lib/auth-cookie";
import { authConfigured, locked, noteFailure, noteSuccess, passwordOk, pendingExpiryTime, startPending } from "@/lib/server/app-auth";

function clientIp(request: Request): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
}

export async function POST(request: Request) {
  await connection();
  if (!authSecret()) return NextResponse.json({ error: "Sign-in is not configured on this server." }, { status: 500 });
  if (!authConfigured()) return NextResponse.json({ error: "Create your password first." }, { status: 400 });
  const ip = clientIp(request);
  if (locked(ip)) return NextResponse.json({ error: "Too many tries. Wait 15 minutes." }, { status: 429 });
  const body = (await request.json().catch(() => ({}))) as { password?: string };
  if (!passwordOk(String(body.password ?? ""))) {
    noteFailure(ip);
    return NextResponse.json({ error: "That password is not right." }, { status: 401 });
  }
  noteSuccess(ip);
  await startPending({ kind: "login", exp: pendingExpiryTime() });
  return NextResponse.json({ totp: true });
}
