const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const PENDING_MS = 5 * 60 * 1000;

export const SESSION_COOKIE = "mc_session";
export const PENDING_COOKIE = "mc_pending";

export type SessionPayload = { kind: "session"; exp: number };
export type PendingPayload =
  | { kind: "login"; exp: number }
  | { kind: "setup"; exp: number; salt: string; hash: string; totpSecret: string };

function bytesToB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function b64urlToBytes(value: string): Uint8Array {
  const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  const bin = atob(value.replaceAll("-", "+").replaceAll("_", "/") + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return bytesToB64url(new Uint8Array(sig));
}

export async function signToken(payload: SessionPayload | PendingPayload, secret: string): Promise<string> {
  const body = bytesToB64url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${body}.${await hmac(secret, body)}`;
}

export async function readToken<T extends { exp: number }>(token: string | undefined, secret: string): Promise<T | null> {
  if (!token || !secret) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!safeEqual(sig, await hmac(secret, body))) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(body))) as T;
    if (!payload?.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function sessionExpiry(): number {
  return Date.now() + SESSION_MS;
}

export function pendingExpiry(): number {
  return Date.now() + PENDING_MS;
}

export function authSecret(): string {
  return process.env.AUTH_SECRET ?? "";
}
