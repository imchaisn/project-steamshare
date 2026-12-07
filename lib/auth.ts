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

/* ── Known-device marker (review 2026-12-08) ─────────────────────────────
 * Sent back only to /api/auth/*. It grants nothing on its own — it is not a
 * session, and verifySession() rejects it (different payload prefix). Its one
 * use: lib/login-throttle.ts counts a login carrying it in its OWN small
 * shared bucket (login:kd, LOGIN_MAX_FAILURES_DEVICE) instead of the global
 * one, so a spray from many addresses cannot lock the owner out of /admin,
 * while a stolen marker still buys only a bounded number of guesses.
 *
 * Second pass (review 2026-12-08):
 *   - Lifetime is the session's (30 days), not 180: a copied marker no longer
 *     outlives the session it came with by months. It is SLIDING: proxy.ts
 *     re-issues it on every admin page view made with a valid session
 *     (shouldRefreshKnownDevice), so an owner who uses /admin keeps it, and
 *     an owner whose session predates the marker gets one on his next visit
 *     without having to log in.
 *   - POST /api/auth/logout clears it (app/api/auth/logout). NOTE: no page
 *     calls that route yet — /admin has no Log out control — so today the
 *     owner can only end a session (and drop this marker) on a shared PC by
 *     sending that POST from devtools, or by clearing the site's cookies.
 *     Until a button ships, logout is not a usable shared-PC protection.
 *   - Revocable on its own: the HMAC also covers KNOWN_DEVICE_GENERATION (an
 *     optional env value, default empty). Changing it invalidates every
 *     marker without rotating AUTH_SECRET, which would also end every session.
 */
export const KNOWN_DEVICE_COOKIE = "steamshare_known_device";
export const KNOWN_DEVICE_MAX_AGE = COOKIE_MAX_AGE; // 30 days, sliding (see above)
export const KNOWN_DEVICE_COOKIE_PATH = "/api/auth";

function knownDeviceGeneration(): string {
  return (typeof process !== "undefined" ? process.env.KNOWN_DEVICE_GENERATION : undefined) ?? "";
}

/** What the HMAC covers: the cookie payload plus the current generation. */
function knownDeviceSigned(payload: string, generation: string) {
  return enc.encode(`${payload}|gen=${generation}`);
}

export async function signKnownDevice(
  secret: string,
  nowMs: number = Date.now(),
  generation: string = knownDeviceGeneration(),
): Promise<string> {
  const payload = `kd1.${nowMs}`;
  const key = await importKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, knownDeviceSigned(payload, generation));
  return `${payload}.${hex(sigBuf)}`;
}

export async function verifyKnownDevice(
  value: string,
  secret: string,
  nowMs: number = Date.now(),
  generation: string = knownDeviceGeneration(),
): Promise<boolean> {
  if (!value || !secret) return false;
  const lastDot = value.lastIndexOf(".");
  if (lastDot === -1) return false;
  const payload = value.slice(0, lastDot);
  const sigHex = value.slice(lastDot + 1);
  const match = /^kd1\.(\d{1,16})$/.exec(payload);
  if (!match) return false;
  const issuedAt = Number(match[1]);
  if (!Number.isFinite(issuedAt)) return false;
  if (issuedAt > nowMs + FUTURE_SKEW_MS) return false;
  if (nowMs - issuedAt > KNOWN_DEVICE_MAX_AGE * 1000) return false;
  try {
    const key = await importKey(secret);
    return await crypto.subtle.verify(
      "HMAC",
      key,
      unhex(sigHex),
      knownDeviceSigned(payload, generation),
    );
  } catch {
    return false;
  }
}

/**
 * Whether proxy.ts should (re)issue the known-device marker on this request,
 * given that it carries a valid session: admin PAGE views only (GET /admin or
 * /admin/...). Not API calls, so programmatic callers never collect one.
 */
export function shouldRefreshKnownDevice(method: string, pathname: string): boolean {
  if (method.toUpperCase() !== "GET") return false;
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

/** Cookie attributes for the known-device marker (set and cleared alike). */
export function knownDeviceCookieOptions(maxAge: number = KNOWN_DEVICE_MAX_AGE) {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict" as const,
    maxAge,
    path: KNOWN_DEVICE_COOKIE_PATH,
  };
}

/** Verify the x-api-secret header for programmatic callers. */
export function verifyApiSecret(headerValue: string | null): boolean {
  const expected = process.env.API_SECRET;
  if (!expected || !headerValue) return false;
  return headerValue === expected;
}
