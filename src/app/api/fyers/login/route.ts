import { connection } from "next/server";

import { loginUrl } from "@/lib/server/fyers/auth";

export async function GET() {
  await connection();
  return Response.redirect(loginUrl(), 302);
}
