import { createAdminClient } from "@/utils/supabase/admin";
import { verifyApiSecret } from "@/lib/auth";

/**
 * DB-backed rate limiting for the public lookup endpoint.
 *
 * WHY NOT PURE PER-IP: our buyers are Malaysian and Malaysian mobile
 * carriers use CGNAT heavily — many unrelated buyers share one public IP.
 * A tight per-IP cap locks out real, paying customers and is close to
 * undiagnosable from a support ticket ("it just says too many attempts").
 * So per-IP is a high backstop here, not the front line.
 *
 * THE THREE CONTROLS:
 *   1. Per-order (primary). A single order id can only be looked up a
 *      bounded number of times per window. This is the control that
 *      matters: it caps the value of a leaked/shared order id, and caps
 *      brute-forcing the Steam username a known order maps to. Generous,
 *      because Guard codes rotate every 30s and a real buyer legitimately
 *      re-looks-up several times per session.
 *   2. Per-IP (backstop). High enough that a busy carrier IP can't trip
 *      it in normal use, low enough that one host can't sweep thousands
 *      of order ids.
 *   3. Outcome weighting. A buyer refreshing a valid order is not an
 *      attacker; a burst of 404s against unknown order ids is. Failed and
 *      blocked attempts cost FAILED_ATTEMPT_WEIGHT× a successful one, so
 *      an enumeration sweep exhausts its budget far faster than a real
 *      buyer ever can.
 *
 * `code_access_log` can't back any of this — it only records codes that
 * were actually served, and a brute-force sweep produces no successes at
 * all. Hence the separate `lookup_attempts` table.
 *
 * ESCAPE HATCH: see `isRateLimitExempt()` (x-api-secret bypass) and
 * `clearRateLimit()` (admin reset, exposed at /api/admin/rate-limit).
 *
 * FAILS OPEN: any error in this module lets the request through. A
 * transient database problem must never take down buyer lookups.
 *
 * REQUIRES migration 0004_rate_limit_scope.sql. Until it is applied the
 * `order_id` / `outcome` columns don't exist, every query here errors, and
 * the endpoint fails open — i.e. is effectively unlimited.
 */

// ── Tunables and types ────────────────────────────────────────
// Live in ./rate-limit-constants so they can be imported by node:test, which
// cannot resolve the `@/` alias this file uses above. Re-exported here so
// every existing `from "@/lib/rate-limit"` import site keeps working.
export * from "./rate-limit-constants";
import {
  MAX_WEIGHTED_ATTEMPTS_PER_ORDER,
  ORDER_WINDOW_SECONDS,
  MAX_WEIGHTED_ATTEMPTS_PER_IP,
  IP_WINDOW_SECONDS,
  SUCCESSFUL_ATTEMPT_WEIGHT,
  FAILED_ATTEMPT_WEIGHT,
  ORDER_KEY_MAX_LENGTH,
  HEAVY_OUTCOMES,
  PENDING_OUTCOME,
  isOverLimit,
  pendingWeightFor,
  orderLimitForGameCount,
  type LookupOutcome,
  type RateLimitScope,
  type RateLimitResult,
  type RateLimitKeys,
  type ScopeStatus,
} from "./rate-limit-constants";


// ── Request helpers ───────────────────────────────────────────

/**
 * Client IP from `x-forwarded-for` (Vercel sets it). The header can be a
 * comma-separated chain of proxies — the first entry is the client.
 * Falls back to "unknown", which is still rate limited as its own bucket.
 */
export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first && first.length > 0 ? first : "unknown";
}

/**
 * Escape hatch #1 — a caller holding the admin API secret skips the
 * limiter entirely and leaves no counters behind.
 *
 * Reuses `verifyApiSecret()` and the existing `API_SECRET` env var, which
 * `proxy.ts` already honours on every non-public route. /api/lookup IS a
 * public route, so proxy.ts never checks the header there — the handler
 * has to. No new secret, nothing extra to keep in sync between
 * .env.local and Vercel.
 */
export function isRateLimitExempt(request: Request): boolean {
  return verifyApiSecret(request.headers.get("x-api-secret"));
}

/**
 * Normalize an order id into a stable bucket key, so `ABC123 ` and
 * `abc123` share one bucket and an oversized string can't be used to
 * write junk into the table.
 */
export function normalizeOrderKey(
  orderId: string | null | undefined,
): string | null {
  if (typeof orderId !== "string") return null;
  const trimmed = orderId.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.slice(0, ORDER_KEY_MAX_LENGTH);
}

// ── Internals ─────────────────────────────────────────────────

function cutoffFor(windowSeconds: number): string {
  return new Date(Date.now() - windowSeconds * 1000).toISOString();
}

/**
 * Weighted score for one bucket over its window.
 *
 * Two exact head-only counts (total, and heavy-outcome only) rather than
 * pulling rows and summing in JS: it stays exact no matter how many rows
 * an attacker piles up, and both counts run in parallel so it costs one
 * round trip. Rows predating migration 0004 carry outcome 'unknown' and
 * are counted at the light weight.
 */
async function scoreBucket(
  column: "ip" | "order_id",
  key: string,
  windowSeconds: number,
): Promise<{ score: number; attempts: number; heavyAttempts: number }> {
  const supabase = createAdminClient();
  const cutoff = cutoffFor(windowSeconds);

  const base = () =>
    supabase
      .from("lookup_attempts")
      .select("id", { count: "exact", head: true })
      .eq(column, key)
      .gte("created_at", cutoff);

  // Per-IP: unsettled rows score heavy too (see pendingWeightFor).
  const heavyOutcomes: string[] =
    pendingWeightFor(column) === FAILED_ATTEMPT_WEIGHT
      ? [...HEAVY_OUTCOMES, PENDING_OUTCOME]
      : [...HEAVY_OUTCOMES];
  const [total, heavy] = await Promise.all([
    base(),
    base().in("outcome", heavyOutcomes),
  ]);

  if (total.error) throw total.error;
  if (heavy.error) throw heavy.error;

  const attempts = total.count ?? 0;
  const heavyAttempts = heavy.count ?? 0;
  const lightAttempts = Math.max(0, attempts - heavyAttempts);

  return {
    attempts,
    heavyAttempts,
    score:
      lightAttempts * SUCCESSFUL_ATTEMPT_WEIGHT +
      heavyAttempts * FAILED_ATTEMPT_WEIGHT,
  };
}

/**
 * Approximate seconds until a blocked bucket frees up: when its oldest
 * attempt in the window ages out. Approximate because with weighting one
 * row ageing out may not by itself drop the score under the limit — it's
 * a Retry-After hint for a human, not a guarantee.
 */
async function retryAfterFor(
  column: "ip" | "order_id",
  key: string,
  windowSeconds: number,
): Promise<number> {
  const now = Date.now();
  try {
    const supabase = createAdminClient();
    const { data, error } = await supabase
      .from("lookup_attempts")
      .select("created_at")
      .eq(column, key)
      .gte("created_at", cutoffFor(windowSeconds))
      .order("created_at", { ascending: true })
      .limit(1);
    if (error) throw error;

    const oldest = data?.[0]?.created_at;
    const expiresAt = oldest
      ? new Date(oldest).getTime() + windowSeconds * 1000
      : now + windowSeconds * 1000;
    return Math.max(1, Math.ceil((expiresAt - now) / 1000));
  } catch {
    return windowSeconds;
  }
}

interface BucketSpec {
  scope: RateLimitScope;
  column: "ip" | "order_id";
  key: string;
  limit: number;
  windowSeconds: number;
}

/**
 * How many games this order id resolves to, for the multi-game reprieve in
 * checkRateLimit().
 *
 * Returns 1 — the base, no reprieve — for anything that does not resolve, and
 * for any failure. FAILING TO THE BASE LIMIT IS THE SAFE DIRECTION: a read
 * error must never quietly hand a caller a ten-fold larger budget.
 *
 * Matched with .eq() on the RAW order id rather than the normalised bucket
 * key, because normalizeOrderKey() lowercases and real Shopee order ids are
 * uppercase (`260906ATWBXXSC`) — an .eq() on the lowered form would match
 * nothing and silently disable the reprieve for every genuine Shopee order.
 */
async function countOrderGames(
  orderId: string | null | undefined,
): Promise<number> {
  if (typeof orderId !== "string" || !orderId.trim()) return 1;
  try {
    const supabase = createAdminClient();
    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("id")
      .eq("shopee_order_id", orderId.trim())
      .maybeSingle();
    if (orderError || !order) return 1;

    const { count, error } = await supabase
      .from("order_games")
      .select("id", { count: "exact", head: true })
      .eq("order_id", order.id);
    if (error) return 1;

    return Math.max(1, count ?? 1);
  } catch {
    return 1;
  }
}

function bucketsFor({ ip, orderId }: RateLimitKeys): BucketSpec[] {
  const buckets: BucketSpec[] = [];
  const orderKey = normalizeOrderKey(orderId);

  // Order first: it's the primary control, and when both would trip it
  // gives the more accurate reason.
  if (orderKey) {
    buckets.push({
      scope: "order",
      column: "order_id",
      key: orderKey,
      limit: MAX_WEIGHTED_ATTEMPTS_PER_ORDER,
      windowSeconds: ORDER_WINDOW_SECONDS,
    });
  }
  buckets.push({
    scope: "ip",
    column: "ip",
    key: ip,
    limit: MAX_WEIGHTED_ATTEMPTS_PER_IP,
    windowSeconds: IP_WINDOW_SECONDS,
  });

  return buckets;
}

// ── Public API ────────────────────────────────────────────────

/**
 * Decide whether this attempt is allowed. Normal path: the caller reserved
 * this request's row first (reserveLookupAttempt) and passes
 * `selfReserved: true`, so concurrent requests see each other; the outcome
 * is filled in afterwards by `recordLookupAttempt({ reservedId })`. Without
 * a reservation the score is history only, as before. Either way exactly
 * `limit` successful attempts fit in a window.
 *
 * Never throws. Fails open.
 */
export async function checkRateLimit(
  keys: RateLimitKeys,
  options: { selfReserved?: boolean } = {},
): Promise<RateLimitResult> {
  // selfReserved: the caller already wrote this request's row with
  // reserveLookupAttempt(), so every score below includes it once.
  const selfIncluded = options.selfReserved === true;
  try {
    const buckets = bucketsFor(keys);
    const scores = await Promise.all(
      buckets.map((b) => scoreBucket(b.column, b.key, b.windowSeconds)),
    );

    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i];
      const selfWeight = pendingWeightFor(bucket.column);
      if (!isOverLimit(scores[i].score, bucket.limit, selfIncluded, selfWeight)) continue;

      // ── The multi-game reprieve ──────────────────────────────────────────
      // The base per-order limit was sized for a one-game order. An order
      // carrying four games legitimately costs about four times as many
      // lookups, so before blocking a buyer we check how many games their
      // order actually has and re-test against the scaled limit.
      //
      // DELIBERATELY ONLY ON THE SLOW PATH. This extra read happens only for
      // a caller who has ALREADY burned the base budget of 20 weighted
      // attempts, so the common case still costs zero extra queries and an
      // enumeration sweep — which is all failures at 3× weight — pays for
      // every one of them before it can ever reach this branch.
      //
      // The count comes from our own tables, never from the request, so this
      // cannot be used to inflate one's own limit.
      if (bucket.scope === "order") {
        const gameCount = await countOrderGames(keys.orderId);
        if (
          gameCount > 1 &&
          !isOverLimit(scores[i].score, orderLimitForGameCount(gameCount), selfIncluded, selfWeight)
        ) {
          continue;
        }
      }

      return {
        allowed: false,
        limitedBy: bucket.scope,
        retryAfterSeconds: await retryAfterFor(
          bucket.column,
          bucket.key,
          bucket.windowSeconds,
        ),
      };
    }

    return { allowed: true };
  } catch (err) {
    console.error("[rate-limit] check failed, failing open:", err);
    return { allowed: true };
  }
}

/**
 * Record one attempt and its outcome. Call once per non-exempt request,
 * including blocked ones (outcome "blocked"), so an attacker hammering a
 * closed door keeps their own window open.
 *
 * Never throws — a failed write must not break the response.
 */
export async function recordLookupAttempt(
  keys: RateLimitKeys & { outcome: LookupOutcome; reservedId?: string | null },
): Promise<void> {
  try {
    const supabase = createAdminClient();
    if (keys.reservedId) {
      // Settle the row reserved before the check. If this update fails the
      // row stays "pending" and keeps counting at its pending weight.
      const { error } = await supabase
        .from("lookup_attempts")
        .update({ outcome: keys.outcome })
        .eq("id", keys.reservedId);
      if (error) throw error;
      return;
    }
    const { error } = await supabase.from("lookup_attempts").insert({
      ip: keys.ip,
      order_id: normalizeOrderKey(keys.orderId),
      outcome: keys.outcome,
    });
    if (error) throw error;
  } catch (err) {
    console.error("[rate-limit] failed to record attempt:", err);
  }
}

/**
 * Reserve this request's lookup_attempts row BEFORE checkRateLimit(), so
 * concurrent requests count each other.
 *
 * WHY (finding 2026-12-08): the attempt used to be written only in the
 * route's finish(), after the order — and possibly a 20 s supplier fetch —
 * had resolved. Every request that started before the first one finished
 * saw the same old score, so a burst of 200 parallel requests for one order
 * all passed a limit of 20. Insert-then-count closes that: request k reads
 * the k-1 rows already reserved ahead of it.
 *
 * Returns the row id, or null if the insert failed — then the caller falls
 * back to the old check-then-record path (still fails open, as before).
 */
export async function reserveLookupAttempt(keys: RateLimitKeys): Promise<string | null> {
  try {
    const supabase = createAdminClient();
    const { data, error } = await supabase
      .from("lookup_attempts")
      .insert({
        ip: keys.ip,
        order_id: normalizeOrderKey(keys.orderId),
        outcome: PENDING_OUTCOME,
      })
      .select("id")
      .single();
    if (error) throw error;
    return (data as { id: string } | null)?.id ?? null;
  } catch (err) {
    console.error("[rate-limit] could not reserve the attempt row; checking without it:", err);
    return null;
  }
}

/**
 * Current state of every bucket for these keys — what /api/admin/rate-limit
 * reports, so a support case can be diagnosed without opening the SQL editor.
 * Throws on DB error; admin-only, never on a buyer path.
 */
export async function describeRateLimit(
  keys: RateLimitKeys,
): Promise<ScopeStatus[]> {
  const buckets = bucketsFor(keys);
  const scores = await Promise.all(
    buckets.map((b) => scoreBucket(b.column, b.key, b.windowSeconds)),
  );

  return buckets.map((bucket, i) => ({
    scope: bucket.scope,
    key: bucket.key,
    windowSeconds: bucket.windowSeconds,
    limit: bucket.limit,
    score: scores[i].score,
    attempts: scores[i].attempts,
    heavyAttempts: scores[i].heavyAttempts,
    blocked: scores[i].score >= bucket.limit,
  }));
}

/**
 * Escape hatch #2 — clear a limit without hand-editing the database.
 * Deletes recorded attempts for an IP and/or an order id (all of them,
 * not just the current window — they serve no purpose outside it).
 * Returns the number of rows removed. Throws on error so the admin route
 * can report a real failure; buyer-facing paths never call this.
 */
export async function clearRateLimit(keys: {
  ip?: string | null;
  orderId?: string | null;
}): Promise<number> {
  const orderKey = normalizeOrderKey(keys.orderId);
  const ip = keys.ip?.trim() || null;
  if (!ip && !orderKey) {
    throw new Error("clearRateLimit requires an ip or an orderId");
  }

  const supabase = createAdminClient();
  let deleted = 0;

  for (const [column, key] of [
    ["ip", ip],
    ["order_id", orderKey],
  ] as const) {
    if (!key) continue;
    const { count, error } = await supabase
      .from("lookup_attempts")
      .delete({ count: "exact" })
      .eq(column, key);
    if (error) throw error;
    deleted += count ?? 0;
  }

  return deleted;
}
