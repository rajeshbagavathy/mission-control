import "server-only";

import crypto from "node:crypto";

import { jwtExp } from "@/lib/server/algotest/session";
import { dataPath, readJson, writeJson } from "@/lib/server/paths";

const AUTH = "https://api-t1.fyers.in/api/v3";
// Cloudflare in front of Fyers rejects non-browser user agents (HTTP 403 "error code: 1010").
export const FYERS_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

interface FyersTokens {
  accessToken: string;
  refreshToken: string | null;
  savedAt: string;
}

const TOKEN_FILE = () => dataPath("fyers-token.json");

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set in .env.local`);
  return v;
}

export function appId(): string {
  return env("FYERS_APP_ID");
}

function appIdHash(): string {
  return crypto.createHash("sha256").update(`${env("FYERS_APP_ID")}:${env("FYERS_SECRET_ID")}`).digest("hex");
}

export function fyersConfigured(): boolean {
  return !!(process.env.FYERS_APP_ID && process.env.FYERS_SECRET_ID && process.env.FYERS_REDIRECT_URI);
}

export function loginUrl(redirectUri = env("FYERS_REDIRECT_URI")): string {
  const q = new URLSearchParams({
    client_id: appId(),
    redirect_uri: redirectUri,
    response_type: "code",
    state: "mission-control",
  });
  return `${AUTH}/generate-authcode?${q}`;
}

async function post(path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${AUTH}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": FYERS_UA },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || data.s !== "ok") throw new Error(`Fyers ${path} failed: ${JSON.stringify(data)}`);
  return data;
}

/**
 * Accepts either a bare auth_code or the full URL Fyers redirected to. Copying a long
 * URL out of a wrapped page or chat can smuggle in line breaks, so all whitespace goes.
 */
export function extractAuthCode(input: string): string {
  const compact = input.replace(/\s+/g, "");
  const fromQuery = compact.match(/[?&]auth_code=([^&#]+)/)?.[1];
  const code = fromQuery ? decodeURIComponent(fromQuery) : compact;
  if (code.split(".").length !== 3) {
    throw new Error("That doesn't look like a Fyers auth code - paste the full URL Fyers redirected you to.");
  }
  return code;
}

function checkAuthCode(authCode: string): void {
  let claims: { app_id?: string; exp?: number };
  try {
    claims = JSON.parse(Buffer.from(authCode.split(".")[1], "base64url").toString());
  } catch {
    throw new Error("The auth code is truncated or garbled - copy the whole redirect URL again.");
  }
  if (claims.app_id && !appId().startsWith(claims.app_id)) {
    throw new Error(`This auth code belongs to Fyers app ${claims.app_id}, not the one in FYERS_APP_ID.`);
  }
  if (claims.exp && claims.exp < Date.now() / 1000) {
    throw new Error("This auth code has expired - log in with Fyers again.");
  }
}

export async function exchangeAuthCode(authCode: string): Promise<void> {
  checkAuthCode(authCode);
  const data = await post("/validate-authcode", {
    grant_type: "authorization_code",
    appIdHash: appIdHash(),
    code: authCode,
  }).catch((err: Error) => {
    if (/invalid auth code/i.test(err.message)) {
      throw new Error(`Fyers rejected the auth code (${err.message}). Log in with Fyers again and paste the new redirect URL right away.`);
    }
    throw err;
  });
  writeJson(TOKEN_FILE(), {
    accessToken: data.access_token as string,
    refreshToken: (data.refresh_token as string) ?? null,
    savedAt: new Date().toISOString(),
  } satisfies FyersTokens);
}

/** Access tokens die every morning; with FYERS_PIN set the 15-day refresh token renews them silently. */
async function refreshWithPin(tokens: FyersTokens): Promise<FyersTokens | null> {
  const pin = process.env.FYERS_PIN;
  if (!pin || !tokens.refreshToken || (jwtExp(tokens.refreshToken) ?? 0) < Date.now() / 1000) return null;
  const data = await post("/validate-refresh-token", {
    grant_type: "refresh_token",
    appIdHash: appIdHash(),
    refresh_token: tokens.refreshToken,
    pin,
  });
  const next = { ...tokens, accessToken: data.access_token as string, savedAt: new Date().toISOString() };
  writeJson(TOKEN_FILE(), next);
  return next;
}

export async function fyersAccessToken(): Promise<string | null> {
  if (!fyersConfigured()) return null;
  const tokens = readJson<FyersTokens>(TOKEN_FILE());
  if (!tokens) return null;
  if ((jwtExp(tokens.accessToken) ?? 0) > Date.now() / 1000 + 60) return tokens.accessToken;
  const refreshed = await refreshWithPin(tokens).catch(() => null);
  return refreshed?.accessToken ?? null;
}

export function fyersStatus(): { configured: boolean; connected: boolean; expiresAt: number | null; canAutoRefresh: boolean } {
  const tokens = fyersConfigured() ? readJson<FyersTokens>(TOKEN_FILE()) : null;
  const exp = tokens ? jwtExp(tokens.accessToken) : null;
  return {
    configured: fyersConfigured(),
    connected: !!exp && exp > Date.now() / 1000,
    expiresAt: exp,
    canAutoRefresh: !!(process.env.FYERS_PIN && tokens?.refreshToken),
  };
}
