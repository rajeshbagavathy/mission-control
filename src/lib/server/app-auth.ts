import "server-only";

import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

import { cookies } from "next/headers";

import { PENDING_COOKIE, PENDING_MS, SESSION_COOKIE, authSecret, pendingExpiry, sessionExpiry, signToken, type PendingPayload } from "@/lib/auth-cookie";
import { kvGet, kvSet } from "@/lib/server/db";

const PASSWORD_KEY = "auth_password";
const TOTP_KEY = "auth_totp";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

type PasswordRecord = { salt: string; hash: string };

const failures = new Map<string, { count: number; until: number }>();

export function authConfigured(): boolean {
  return Boolean(kvGet<PasswordRecord>(PASSWORD_KEY) && kvGet<string>(TOTP_KEY));
}

export function hashPassword(password: string): PasswordRecord {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 32).toString("hex");
  return { salt, hash };
}

export function passwordOk(password: string): boolean {
  const saved = kvGet<PasswordRecord>(PASSWORD_KEY);
  if (!saved) return false;
  const next = scryptSync(password, saved.salt, 32);
  const prev = Buffer.from(saved.hash, "hex");
  return next.length === prev.length && timingSafeEqual(next, prev);
}

export function setupCodeOk(code: string): boolean {
  const expected = process.env.AUTH_SETUP_CODE ?? "";
  if (!expected || code.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(code), Buffer.from(expected));
}

function base32Encode(bytes: Buffer): string {
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += 5) {
    const chunk = bits.slice(i, i + 5).padEnd(5, "0");
    out += ALPHABET[Number.parseInt(chunk, 2)];
  }
  return out;
}

function base32Decode(value: string): Buffer {
  const clean = value.toUpperCase().replace(/=+$/g, "");
  let bits = "";
  for (const char of clean) {
    const idx = ALPHABET.indexOf(char);
    if (idx < 0) continue;
    bits += idx.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(Number.parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", secret).update(msg).digest();
  const offset = digest[digest.length - 1] & 0xf;
  const bin = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(bin % 1_000_000).padStart(6, "0");
}

export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpOk(code: string, secret = kvGet<string>(TOTP_KEY)): boolean {
  if (!secret) return false;
  const digits = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(digits)) return false;
  const key = base32Decode(secret);
  const counter = Math.floor(Date.now() / 30_000);
  return [-1, 0, 1].some((step) => hotp(key, counter + step) === digits);
}

export function totpUri(secret: string): string {
  const label = encodeURIComponent("Mission Control");
  return `otpauth://totp/${label}?secret=${secret}&issuer=${label}&algorithm=SHA1&digits=6&period=30`;
}

export function saveLogin(passwordHash: PasswordRecord, totpSecret: string): void {
  kvSet(PASSWORD_KEY, passwordHash);
  kvSet(TOTP_KEY, totpSecret);
}

export function locked(ip: string): boolean {
  const row = failures.get(ip);
  return Boolean(row && row.until > Date.now());
}

export function noteFailure(ip: string): void {
  const row = failures.get(ip);
  const count = row && row.until > Date.now() ? row.count + 1 : 1;
  failures.set(ip, { count, until: count >= 8 ? Date.now() + 15 * 60_000 : Date.now() + 10 * 60_000 });
}

export function noteSuccess(ip: string): void {
  failures.delete(ip);
}

function cookieBase(maxAge: number) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge,
  };
}

export async function startPending(payload: PendingPayload): Promise<void> {
  const token = await signToken(payload, authSecret());
  const jar = await cookies();
  jar.set(PENDING_COOKIE, token, cookieBase(Math.floor(PENDING_MS / 1000)));
}

export async function startSession(): Promise<void> {
  const token = await signToken({ kind: "session", exp: sessionExpiry() }, authSecret());
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, cookieBase(Math.floor((sessionExpiry() - Date.now()) / 1000)));
  jar.delete(PENDING_COOKIE);
}

export function pendingExpiryTime(): number {
  return pendingExpiry();
}
