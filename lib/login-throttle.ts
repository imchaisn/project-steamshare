/**
 * Throttle for POST /api/auth/login.
 *
 * WHY (finding 2026-12-08): the admin login compared one password with no
 * rate limit, lockout or delay, and a session unlocks
 * /api/admin/accounts/reveal — every Steam password in the fleet. A spraying
 * loop at full Vercel concurrency had nothing in its way.
 *
 * Reuses the lookup_attempts table (no migration): login attempts are written
 * with `ip = "login:<ip>"` so they never share a bucket with buyer lookups,
 * and each FAILED login is one row with outcome "failure". Two buckets:
 *   - per IP:  LOGIN_MAX_FAILURES_PER_IP failures per window;
 *   - global:  LOGIN_MAX_FAILURES_GLOBAL failures per window across all IPs,
 *              so rotating addresses does not buy unlimited guesses.
 *
 * REVIEW 2026-12-08 — three repairs:
 *   - RESERVE, THEN COUNT. The check used to count existing rows and the
 *     failure row was written only after the password compare, so a burst of
 *     parallel guesses all saw 0 and all got through. Now each attempt writes
 *     its failure row in both buckets FIRST, then counts with itself included
 *     (same pattern as reserveLookupAttempt in lib/rate-limit.ts). A request
 *     that is blocked deletes its rows; a correct password deletes its rows;
 *     a wrong password keeps them. At most the cap's worth of wrong guesses
 *     can pass per window, whatever the concurrency.
 *   - THE OWNER CANNOT BE LOCKED OUT BY THE GLOBAL CAP. It used to block every
 *     caller, the owner's correct password included, for as long as a spray
 *     kept it topped up (~7 requests a minute). Callers now come in three
 *     tiers (LoginTier), each with its own SHARED bucket next to the per-IP
 *     one:
 *       untrusted — login:*  capped at LOGIN_MAX_FAILURES_GLOBAL;
 *       device    — login:kd capped at LOGIN_MAX_FAILURES_DEVICE: a browser
 *                   carrying the signed known-device cookie (lib/auth.ts). A
 *                   spray from untrusted callers cannot fill this bucket, so
 *                   it cannot lock the owner out; and a STOLEN marker buys
 *                   only this small bounded number of guesses, not unlimited
 *                   distributed guessing (review 2026-12-08, second pass:
 *                   the marker used to skip every shared cap);
 *       api       — a valid x-api-secret: no shared cap (a holder of
 *                   API_SECRET already passes the proxy on every admin route).
 *     The per-IP cap applies to every tier.
 *
 * ESCAPE HATCH. If the owner is locked out anyway (no marker on this device,
 * or the login:kd bucket was filled by a stolen marker), clear a bucket with
 * API_SECRET:
 *   DELETE /api/admin/rate-limit?ip=login:*      (untrusted shared bucket)
 *   DELETE /api/admin/rate-limit?ip=login:kd     (known-device shared bucket)
 *   DELETE /api/admin/rate-limit?ip=login:1.2.3.4   (one IPv4 address)
 *   DELETE /api/admin/rate-limit?ip=login:2001:db8:1:2::/64  (an IPv6 /64:
 *          the key is login:<first four groups, leading zeros dropped>::/64,
 *          see ipBucketKey; URL-encode it)
 * with header `x-api-secret: <API_SECRET>`. A login request carrying that
 * header is itself exempt from both shared caps.
 *   - IPv6 is bucketed per /64, so one cheap VPS cannot rotate through 2^64
 *     per-address buckets.
 *
 * Fails OPEN on a database error, same as the lookup limiter: the password
 * check still applies.
 */

export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const LOGIN_MAX_FAILURES_PER_IP = 10;
export const LOGIN_MAX_FAILURES_GLOBAL = 100;
/** Shared cap for callers carrying the known-device marker (tier "device"). */
export const LOGIN_MAX_FAILURES_DEVICE = 20;
export const LOGIN_BUCKET_PREFIX = "login:";
/** Untrusted and api-tier failed logins also land here, for the global cap. */
export const LOGIN_GLOBAL_BUCKET = "login:*";
/** Known-device failed logins land here instead of login:*. */
export const LOGIN_DEVICE_BUCKET = "login:kd";

/**
 * Who is asking. "device": a valid known-device cookie; "api": a valid
 * x-api-secret header; "untrusted": everyone else.
 */
export type LoginTier = "untrusted" | "device" | "api";

/** The shared (all-addresses) bucket a tier's failures are counted in. */
export function sharedBucketFor(tier: LoginTier): string {
  return tier === "device" ? LOGIN_DEVICE_BUCKET : LOGIN_GLOBAL_BUCKET;
}

/**
 * The per-address key: IPv4 as-is, IPv6 reduced to its /64 (one customer's
 * allocation), IPv4-mapped IPv6 back to the IPv4. Anything unparseable is
 * used verbatim, lower-cased.
 */
export function ipBucketKey(ip: string): string {
  let a = ip.trim().toLowerCase();
  if (!a.includes(":")) return a;
  a = a.replace(/^\[/, "").replace(/\]$/, "").split("%")[0];

  const mapped = /^(?:0{0,4}:){0,5}(?:0{0,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped || a.startsWith("::ffff:")) {
    const v4 = a.slice(a.lastIndexOf(":") + 1);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4)) return v4;
  }
  if (a.includes(".")) return a; // other embedded-IPv4 forms: rare, keep verbatim

  const halves = a.split("::");
  if (halves.length > 2) return a;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return a;
    groups = [...head, ...Array(missing).fill("0"), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return a;
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}

export function loginBucketFor(ip: string): string {
  return `${LOGIN_BUCKET_PREFIX}${ipBucketKey(ip)}`;
}

/** Counts of EXISTING failures (this attempt not included). */
export function loginBlocked(failuresFromIp: number, failuresGlobal: number): boolean {
  return failuresFromIp >= LOGIN_MAX_FAILURES_PER_IP || failuresGlobal >= LOGIN_MAX_FAILURES_GLOBAL;
}

export type LoginBlock = "ip" | "global" | null;

/**
 * Decide on counts that INCLUDE this attempt's own reserved row (so the
 * N+1th attempt is the first one blocked, same as loginBlocked). The second
 * count is the tier's shared bucket (sharedBucketFor): login:* capped at
 * LOGIN_MAX_FAILURES_GLOBAL for "untrusted", login:kd capped at
 * LOGIN_MAX_FAILURES_DEVICE for "device", and no shared cap for "api".
 */
export function loginBlockedReserved(
  failuresFromIpIncludingSelf: number,
  failuresSharedIncludingSelf: number,
  tier: LoginTier,
): LoginBlock {
  if (failuresFromIpIncludingSelf > LOGIN_MAX_FAILURES_PER_IP) return "ip";
  if (tier === "untrusted" && failuresSharedIncludingSelf > LOGIN_MAX_FAILURES_GLOBAL) return "global";
  if (tier === "device" && failuresSharedIncludingSelf > LOGIN_MAX_FAILURES_DEVICE) return "global";
  return null;
}

/**
 * Compare two strings without returning early on the first difference, so
 * response timing does not reveal how much of a guess was right. Length is
 * still observable; the password's length is not the secret.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

/* ── Impure: reads/writes lookup_attempts ─────────────────────────────── */

type ThrottleClient = Awaited<ReturnType<typeof import("@/utils/supabase/admin")["createAdminClient"]>>;
let testClient: unknown = null;

/** Tests only: route this module's queries to an in-memory fake. */
export function __setLoginThrottleClientForTests(fake: unknown): void {
  testClient = fake;
}

async function client(): Promise<ThrottleClient> {
  if (testClient) return testClient as ThrottleClient;
  // Deferred so the pure half above stays loadable on bare `node --test`.
  const mod = await import("@/utils/supabase/admin");
  return mod.createAdminClient();
}

async function countFailures(bucket: string): Promise<number> {
  const supabase = await client();
  const cutoff = new Date(Date.now() - LOGIN_WINDOW_SECONDS * 1000).toISOString();
  const { count, error } = await supabase
    .from("lookup_attempts")
    .select("id", { count: "exact", head: true })
    .eq("ip", bucket)
    .eq("outcome", "failure")
    .gte("created_at", cutoff);
  if (error) throw error;
  return count ?? 0;
}

export interface LoginReservation {
  blocked: LoginBlock;
  /** Ids of this attempt's rows; empty when the reservation itself failed. */
  reservedIds: string[];
}

/**
 * Write this attempt's failure rows in both buckets, THEN count, so parallel
 * attempts see each other. A blocked attempt removes its own rows (a blocked
 * request is not a guess). Never throws: on any database error it falls back
 * to the old count-only check and returns no reservation, and the caller
 * records a wrong password with recordLoginFailure() as before.
 */
export async function reserveLoginAttempt(
  ip: string,
  options: { tier?: LoginTier } = {},
): Promise<LoginReservation> {
  const tier: LoginTier = options.tier ?? "untrusted";
  const shared = sharedBucketFor(tier);
  let reservedIds: string[] = [];
  try {
    const supabase = await client();
    const { data, error } = await supabase
      .from("lookup_attempts")
      .insert([
        { ip: loginBucketFor(ip), order_id: null, outcome: "failure" },
        { ip: shared, order_id: null, outcome: "failure" },
      ])
      .select("id");
    if (error) throw error;
    reservedIds = ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
    if (reservedIds.length !== 2) throw new Error("reservation returned no ids");
  } catch (err) {
    console.error("[login-throttle] could not reserve, falling back to count-only:", err);
    if (reservedIds.length > 0) await clearLoginReservation(reservedIds);
    const blocked = await isLoginThrottled(ip, { tier });
    return { blocked: blocked ? "ip" : null, reservedIds: [] };
  }

  try {
    const [fromIp, sharedCount] = await Promise.all([
      countFailures(loginBucketFor(ip)),
      countFailures(shared),
    ]);
    const blocked = loginBlockedReserved(fromIp, sharedCount, tier);
    if (blocked) {
      await clearLoginReservation(reservedIds);
      return { blocked, reservedIds: [] };
    }
    return { blocked: null, reservedIds };
  } catch (err) {
    // Fail open; the reserved rows stay and count as this attempt's failure
    // unless the password turns out right (the caller then clears them).
    console.error("[login-throttle] check failed, failing open:", err);
    return { blocked: null, reservedIds };
  }
}

/** Remove this attempt's reserved rows (correct password, or blocked). Never throws. */
export async function clearLoginReservation(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const supabase = await client();
    const { error } = await supabase.from("lookup_attempts").delete().in("id", ids);
    if (error) throw error;
  } catch (err) {
    console.error("[login-throttle] could not clear a login reservation:", err);
  }
}

/**
 * Count-only check (no reservation). Used as the fallback when the
 * reservation insert fails. Never throws. Fails open (returns false) on a
 * database error.
 */
export async function isLoginThrottled(
  ip: string,
  options: { tier?: LoginTier } = {},
): Promise<boolean> {
  const tier: LoginTier = options.tier ?? "untrusted";
  try {
    const [fromIp, sharedCount] = await Promise.all([
      countFailures(loginBucketFor(ip)),
      countFailures(sharedBucketFor(tier)),
    ]);
    // Existing rows only (this attempt not included), hence +1.
    return loginBlockedReserved(fromIp + 1, sharedCount + 1, tier) !== null;
  } catch (err) {
    console.error("[login-throttle] check failed, failing open:", err);
    return false;
  }
}

/** Record one failed login in its per-IP and shared buckets. Never throws. */
export async function recordLoginFailure(ip: string, tier: LoginTier = "untrusted"): Promise<void> {
  try {
    const supabase = await client();
    const { error } = await supabase.from("lookup_attempts").insert([
      { ip: loginBucketFor(ip), order_id: null, outcome: "failure" },
      { ip: sharedBucketFor(tier), order_id: null, outcome: "failure" },
    ]);
    if (error) throw error;
  } catch (err) {
    console.error("[login-throttle] failed to record a failed login:", err);
  }
}
