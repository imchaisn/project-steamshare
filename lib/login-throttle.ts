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
 *     kept it topped up (~7 requests a minute). A request carrying a valid
 *     x-api-secret, or the signed known-device cookie a successful login
 *     sets (lib/auth.ts), is exempt from the GLOBAL cap only. The per-IP cap
 *     still applies to everyone, and the global cap still stops anyone else.
 *   - IPv6 is bucketed per /64, so one cheap VPS cannot rotate through 2^64
 *     per-address buckets.
 *
 * Fails OPEN on a database error, same as the lookup limiter: the password
 * check still applies.
 */

export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const LOGIN_MAX_FAILURES_PER_IP = 10;
export const LOGIN_MAX_FAILURES_GLOBAL = 100;
export const LOGIN_BUCKET_PREFIX = "login:";
/** All failed logins also land in this one bucket, for the global cap. */
export const LOGIN_GLOBAL_BUCKET = "login:*";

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
 * N+1th attempt is the first one blocked, same as loginBlocked). A trusted
 * caller (valid x-api-secret or known-device cookie) skips the global cap
 * only.
 */
export function loginBlockedReserved(
  failuresFromIpIncludingSelf: number,
  failuresGlobalIncludingSelf: number,
  trusted: boolean,
): LoginBlock {
  if (failuresFromIpIncludingSelf > LOGIN_MAX_FAILURES_PER_IP) return "ip";
  if (!trusted && failuresGlobalIncludingSelf > LOGIN_MAX_FAILURES_GLOBAL) return "global";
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
  options: { trusted?: boolean } = {},
): Promise<LoginReservation> {
  const trusted = options.trusted === true;
  let reservedIds: string[] = [];
  try {
    const supabase = await client();
    const { data, error } = await supabase
      .from("lookup_attempts")
      .insert([
        { ip: loginBucketFor(ip), order_id: null, outcome: "failure" },
        { ip: LOGIN_GLOBAL_BUCKET, order_id: null, outcome: "failure" },
      ])
      .select("id");
    if (error) throw error;
    reservedIds = ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
    if (reservedIds.length !== 2) throw new Error("reservation returned no ids");
  } catch (err) {
    console.error("[login-throttle] could not reserve, falling back to count-only:", err);
    if (reservedIds.length > 0) await clearLoginReservation(reservedIds);
    const blocked = await isLoginThrottled(ip, { trusted });
    return { blocked: blocked ? "ip" : null, reservedIds: [] };
  }

  try {
    const [fromIp, global] = await Promise.all([
      countFailures(loginBucketFor(ip)),
      countFailures(LOGIN_GLOBAL_BUCKET),
    ]);
    const blocked = loginBlockedReserved(fromIp, global, trusted);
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
  options: { trusted?: boolean } = {},
): Promise<boolean> {
  try {
    const [fromIp, global] = await Promise.all([
      countFailures(loginBucketFor(ip)),
      countFailures(LOGIN_GLOBAL_BUCKET),
    ]);
    return options.trusted === true
      ? fromIp >= LOGIN_MAX_FAILURES_PER_IP
      : loginBlocked(fromIp, global);
  } catch (err) {
    console.error("[login-throttle] check failed, failing open:", err);
    return false;
  }
}

/** Record one failed login in both buckets. Never throws. */
export async function recordLoginFailure(ip: string): Promise<void> {
  try {
    const supabase = await client();
    const { error } = await supabase.from("lookup_attempts").insert([
      { ip: loginBucketFor(ip), order_id: null, outcome: "failure" },
      { ip: LOGIN_GLOBAL_BUCKET, order_id: null, outcome: "failure" },
    ]);
    if (error) throw error;
  } catch (err) {
    console.error("[login-throttle] failed to record a failed login:", err);
  }
}
