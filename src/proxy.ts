import { NextResponse, type NextRequest } from "next/server";

import { SESSION_COOKIE, authSecret, readToken, type SessionPayload } from "@/lib/auth-cookie";

const PUBLIC = ["/login", "/api/auth/status", "/api/auth/setup", "/api/auth/login", "/api/auth/totp", "/api/auth/logout"];

function isPublic(pathname: string): boolean {
  return PUBLIC.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (isPublic(pathname)) return NextResponse.next();
  const session = await readToken<SessionPayload>(request.cookies.get(SESSION_COOKIE)?.value, authSecret());
  if (session?.kind === "session") return NextResponse.next();
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Sign in required" }, { status: 401 });
  }
  const url = request.nextUrl.clone();
  url.pathname = "/login";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
