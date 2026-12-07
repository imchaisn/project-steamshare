/**
 * HMAC-SHA-256 cookie signing/verification using the Web Crypto API.
 * Works in both the Edge runtime (middleware) and the Node.js runtime
 * (Route Handlers). No Node-only imports.
 */

export const COOKIE_NAME = "steamshare_auth";
export const COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function unhex(str: string): ArrayBuffer {
  const pairs = str.match(/.{2}/g);
  if (!pairs) return new ArrayBuffer(0);
  const arr = new Uint8Array(pairs.map((h) => parseInt(h, 16)));
  return arr.buffer as ArrayBuffer;
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/** Create a signed cookie value: `v1.<timestamp>.<hmac_hex>` */
export async function signSession(secret: string, nowMs: number = Date.now()): Promise<string> {
  const payload = `v1.${nowMs}`;
  const key = await importKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return `${payload}.${hex(sigBuf)}`;
}

/** Clock skew tolerated for a timestamp slightly in the future. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * Verify a signed cookie value.
 *
 * Returns true only if the HMAC is valid AND the signed timestamp is no
 * older than COOKIE_MAX_AGE (and not in the future). Before 2026-12-08 the
 * timestamp was never read and the 30-day Max-Age was only a browser hint,
 * so a cookie copied once (infostealer, shared HAR file) stayed valid until
 * AUTH_SECRET was rotated. Rotating AUTH_SECRET is still the way to revoke
 * every session at once.
 */
export async function verifySession(
  value: string,
  secret: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const lastDot = value.lastIndexOf(".");
  if (lastDot === -1) return false;

  const payload = value.slice(0, lastDot);
  const sigHex = value.slice(lastDot + 1);

  const match = /^v1\.(\d{1,16})$/.exec(payload);
  if (!match) return false;
  const issuedAt = Number(match[1]);
  if (!Number.isFinite(issuedAt)) return false;
  if (issuedAt > nowMs + FUTURE_SKEW_MS) return false;
  if (nowMs - issuedAt > COOKIE_MAX_AGE * 1000) return false;

  try {
    const key = await importKey(secret);
    return await crypto.subtle.verify(
      "HMAC",
      key,
      unhex(sigHex),
      enc.encode(payload),
    );
  } catch {
    return false;
  }
}

/** Verify the x-api-secret header for programmatic callers. */
export function verifyApiSecret(headerValue: string | null): boolean {
  const expected = process.env.API_SECRET;
  if (!expected || !headerValue) return false;
  return headerValue === expected;
}
