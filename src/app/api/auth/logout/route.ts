import { cookies } from "next/headers";
import { connection, NextResponse } from "next/server";

import { PENDING_COOKIE, SESSION_COOKIE } from "@/lib/auth-cookie";

export async function POST() {
  await connection();
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  jar.delete(PENDING_COOKIE);
  return NextResponse.json({ ok: true });
}
