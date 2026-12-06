import "server-only";

import { dataPath, readJson, writeJson } from "@/lib/server/paths";

// AlgoTest's web app authenticates with two cookies set at login:
// access_token_cookie (httpOnly JWT, ~3 day lifetime) and csrf_access_token
// (echoed back in the X-CSRF-TOKEN-ACCESS header). There is no public login API,
// so a headless Chromium session logs in through the real form only when the
// JWT is missing/near expiry; every data call after that is plain HTTP.

export interface AlgoSession {
  accessToken: string;
  csrfToken: string;
  userAgent: string;
  expiresAt: number; // unix seconds, from the JWT exp claim
  refreshedAt: string;
}

const SESSION_FILE = () => dataPath("algotest-session.json");
const PROFILE_DIR = () => dataPath("algotest-profile");
const REFRESH_MARGIN_S = 6 * 3600;
const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const globalState = globalThis as unknown as { __algoLogin?: Promise<AlgoSession> };

export function jwtExp(token: string): number | null {
  try {
    const payload = token.split(".")[1];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: number };
    return claims.exp ?? null;
  } catch {
    return null;
  }
}

export function loadSession(): AlgoSession | null {
  return readJson<AlgoSession>(SESSION_FILE());
}

function isFresh(s: AlgoSession | null): s is AlgoSession {
  return !!s && s.expiresAt - REFRESH_MARGIN_S > Date.now() / 1000;
}

export async function getSession(): Promise<AlgoSession> {
  const current = loadSession();
  if (isFresh(current)) return current;
  return refreshSession();
}

/** Single-flight: concurrent callers share one browser login. */
export function refreshSession(): Promise<AlgoSession> {
  globalState.__algoLogin ??= loginWithBrowser().finally(() => {
    globalState.__algoLogin = undefined;
  });
  return globalState.__algoLogin;
}

export class AlgoLoginError extends Error {}

async function loginWithBrowser(): Promise<AlgoSession> {
  const phone = process.env.ALGOTEST_PHONE;
  const password = process.env.ALGOTEST_PASSWORD;
  const { chromium } = await import("playwright");

  const context = await chromium.launchPersistentContext(PROFILE_DIR(), {
    headless: true,
    viewport: { width: 1440, height: 900 },
  });
  try {
    const previous = loadSession();
    if (previous) {
      await context.addCookies(
        [
          { name: "access_token_cookie", value: previous.accessToken, httpOnly: true },
          { name: "csrf_access_token", value: previous.csrfToken, httpOnly: false },
        ].map((c) => ({ ...c, domain: ".algotest.in", path: "/", secure: true, sameSite: "Lax" as const })),
      );
    }

    const page = context.pages()[0] ?? (await context.newPage());
    // "Credits:" in the top-right account badge only renders for a logged-in user.
    const loggedInMarker = page.locator("text=Credits:").first();
    await page.goto("https://algotest.in/backtest", { waitUntil: "domcontentloaded" });
    const alreadyIn = await loggedInMarker
      .waitFor({ state: "visible", timeout: 15_000 })
      .then(() => true)
      .catch(() => false);

    const tokenBefore = (await context.cookies("https://api.algotest.in")).find(
      (c) => c.name === "access_token_cookie",
    )?.value;
    const tokenNearExpiry = !tokenBefore || (jwtExp(tokenBefore) ?? 0) - REFRESH_MARGIN_S < Date.now() / 1000;

    if (!alreadyIn || tokenNearExpiry) {
      if (!phone || !password) {
        throw new AlgoLoginError("AlgoTest session expired and ALGOTEST_PHONE / ALGOTEST_PASSWORD are not set in .env.local");
      }
      if (alreadyIn) {
        // A still-valid-but-expiring session shows "You are already logged in" on /login
        // instead of the form, so drop the old cookies to force a real login.
        await context.clearCookies({ name: "access_token_cookie" });
        await context.clearCookies({ name: "csrf_access_token" });
      }
      await page.goto("https://algotest.in/login", { waitUntil: "domcontentloaded" });
      await page.locator('input[name="phone"]').fill(phone);
      await page.locator('input[name="password"]').fill(password);
      await page.locator('button[type="submit"]:has-text("Login")').click();
      await page.waitForLoadState("networkidle").catch(() => undefined);
      await page.goto("https://algotest.in/backtest", { waitUntil: "domcontentloaded" });
      const ok = await loggedInMarker
        .waitFor({ state: "visible", timeout: 20_000 })
        .then(() => true)
        .catch(() => false);
      if (!ok) throw new AlgoLoginError("AlgoTest login did not complete (wrong credentials, OTP prompt, or a UI change).");
    }

    const cookies = await context.cookies("https://api.algotest.in");
    const access = cookies.find((c) => c.name === "access_token_cookie")?.value;
    const csrf = cookies.find((c) => c.name === "csrf_access_token")?.value;
    if (!access || !csrf) throw new AlgoLoginError("Logged in, but AlgoTest did not set access_token_cookie / csrf_access_token.");

    const session: AlgoSession = {
      accessToken: access,
      csrfToken: csrf,
      userAgent: (await page.evaluate(() => navigator.userAgent)).replace("HeadlessChrome", "Chrome") || DEFAULT_UA,
      expiresAt: jwtExp(access) ?? Math.floor(Date.now() / 1000) + 24 * 3600,
      refreshedAt: new Date().toISOString(),
    };
    writeJson(SESSION_FILE(), session);
    return session;
  } finally {
    await context.close();
  }
}
