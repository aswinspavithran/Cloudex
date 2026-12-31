/**
 * Telegram one-time linking codes (pure — unit-tested).
 *
 * A code is: random, 10 chars, from an unambiguous alphabet (no 0/O/1/I),
 * single-use, expires after 10 minutes. Knowing the code IS the
 * authorization to link a Telegram chat to the Cloudex account that
 * requested it — the code is shown only to that signed-in user.
 */
import { randomBytes } from "node:crypto";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const LINK_TTL_MS = 10 * 60_000;

export function generateLinkCode(): string {
  const bytes = randomBytes(10);
  let code = "";
  for (let i = 0; i < 10; i++) {
    code += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return code;
}

export function isValidLinkCode(code: unknown): code is string {
  return typeof code === "string" && /^[A-HJ-NP-Z2-9]{10}$/.test(code);
}

export function isExpired(expiresAtMs: number, nowMs: number = Date.now()): boolean {
  return nowMs >= expiresAtMs;
}
