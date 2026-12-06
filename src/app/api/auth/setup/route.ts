import QRCode from "qrcode";
import { connection, NextResponse } from "next/server";

import { authSecret } from "@/lib/auth-cookie";
import { authConfigured, hashPassword, newTotpSecret, pendingExpiryTime, setupCodeOk, startPending, totpUri } from "@/lib/server/app-auth";

export async function POST(request: Request) {
  await connection();
  if (!authSecret()) return NextResponse.json({ error: "Sign-in is not configured on this server." }, { status: 500 });
  if (authConfigured()) return NextResponse.json({ error: "Sign-in is already set up." }, { status: 400 });
  const body = (await request.json().catch(() => ({}))) as { setupCode?: string; password?: string };
  const setupCode = String(body.setupCode ?? "");
  const password = String(body.password ?? "");
  if (!setupCodeOk(setupCode)) return NextResponse.json({ error: "That setup code is not right." }, { status: 401 });
  if (password.length < 8) return NextResponse.json({ error: "Use at least 8 characters." }, { status: 400 });
  const secret = newTotpSecret();
  const passwordHash = hashPassword(password);
  await startPending({ kind: "setup", exp: pendingExpiryTime(), salt: passwordHash.salt, hash: passwordHash.hash, totpSecret: secret });
  const qr = await QRCode.toDataURL(totpUri(secret), { margin: 1, width: 220 });
  return NextResponse.json({ qr, secret });
}
