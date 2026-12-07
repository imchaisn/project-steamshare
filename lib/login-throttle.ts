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
 * The global cap can lock the owner out too while someone is spraying. That
 * is the intended trade: the owner waits out the window (or clears it with
 * /api/admin/rate-limit using an API_SECRET), the attacker gets nothing.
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

export function loginBucketFor(ip: string): string {
  return `${LOGIN_BUCKET_PREFIX}${ip}`;
}

export function loginBlocked(failuresFromIp: number, failuresGlobal: number): boolean {
  return failuresFromIp >= LOGIN_MAX_FAILURES_PER_IP || failuresGlobal >= LOGIN_MAX_FAILURES_GLOBAL;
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

async function client() {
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

/** Never throws. Fails open (returns false) on a database error. */
export async function isLoginThrottled(ip: string): Promise<boolean> {
  try {
    const [fromIp, global] = await Promise.all([
      countFailures(loginBucketFor(ip)),
      countFailures(LOGIN_GLOBAL_BUCKET),
    ]);
    return loginBlocked(fromIp, global);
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
