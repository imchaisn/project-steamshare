/**
 * Atomic claim for a forced Guard-code refresh (`refresh: true` on
 * /api/lookup), keyed on the SUPPLIER ORDER (site + order id) whose
 * redemptions it spends. Review 2026-12-08:
 *   - the old gate read the supplier ledger, which is written only AFTER a
 *     fetch completes, so parallel refreshes all saw the same old timestamp
 *     and were all honoured — each spending a real redemption;
 *   - it was keyed on the GameShare order, but the redemption budget belongs
 *     to the supplier order, which several games or orders can share.
 *
 * Now: (1) a real fetch on this supplier order inside REFRESH_COOLDOWN_MS
 * (from supplier_code_log) refuses; (2) otherwise a claim row is written to
 * lookup_attempts under `ip = "refresh:<site>:<order>"` (never a real IP, so
 * it never touches a buyer's rate-limit bucket) and the EARLIEST claim inside
 * the cooldown wins. Concurrent requests all see each other's rows, so only
 * one is honoured per window; the losers delete their rows.
 *
 * Fails OPEN (honours the refresh) on any database error, which is exactly
 * the behaviour before the cooldown existed.
 */
import { REFRESH_COOLDOWN_MS, refreshRetryAfterSeconds } from "./lookup-input.ts";

export const REFRESH_BUCKET_PREFIX = "refresh:";
export const REFRESH_CLAIM_OUTCOME = "refresh";

export function refreshBucketFor(site: string, supplierOrderId: string): string {
  return `${REFRESH_BUCKET_PREFIX}${site.trim().toLowerCase()}:${supplierOrderId
    .trim()
    .toLowerCase()
    .slice(0, 64)}`;
}

export type RefreshDecision =
  | { honour: true }
  | { honour: false; retryAfterSeconds: number };

/* Minimal structural type for the supabase-js calls used here. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = { from: (table: string) => any };

export async function claimForcedRefresh(
  db: Db,
  target: { site: string; supplierOrderId: string },
  nowMs: number = Date.now(),
): Promise<RefreshDecision> {
  const cutoffIso = new Date(nowMs - REFRESH_COOLDOWN_MS).toISOString();
  try {
    // (1) A real fetch moments ago (a normal press or an earlier refresh).
    const { data: last, error: lastError } = await db
      .from("supplier_code_log")
      .select("fetched_at")
      .eq("supplier_site", target.site)
      .eq("supplier_order_id", target.supplierOrderId)
      .order("fetched_at", { ascending: false })
      .limit(1);
    if (lastError) throw lastError;
    const lastAt = (last as Array<{ fetched_at: string }> | null)?.[0]?.fetched_at;
    const lastMs = lastAt ? Date.parse(lastAt) : NaN;
    if (Number.isFinite(lastMs) && nowMs - lastMs <= REFRESH_COOLDOWN_MS) {
      return { honour: false, retryAfterSeconds: refreshRetryAfterSeconds(lastMs, nowMs) };
    }

    // (2) Claim; the earliest claim inside the window wins.
    const bucket = refreshBucketFor(target.site, target.supplierOrderId);
    const { data: mine, error: insertError } = await db
      .from("lookup_attempts")
      .insert({ ip: bucket, order_id: null, outcome: REFRESH_CLAIM_OUTCOME })
      .select("id");
    if (insertError) throw insertError;
    const myId = (mine as Array<{ id: string }> | null)?.[0]?.id;
    if (!myId) return { honour: true };

    const { data: claims, error: claimsError } = await db
      .from("lookup_attempts")
      .select("id, created_at")
      .eq("ip", bucket)
      .gte("created_at", cutoffIso)
      .order("created_at", { ascending: true })
      .limit(1);
    if (claimsError) throw claimsError;
    const first = (claims as Array<{ id: string; created_at: string }> | null)?.[0];
    if (!first || first.id === myId) return { honour: true };

    await db.from("lookup_attempts").delete().eq("id", myId);
    const firstMs = Date.parse(first.created_at);
    return {
      honour: false,
      retryAfterSeconds: Number.isFinite(firstMs)
        ? refreshRetryAfterSeconds(firstMs, nowMs)
        : Math.ceil(REFRESH_COOLDOWN_MS / 1000),
    };
  } catch (err) {
    console.error("[refresh-claim] check failed, honouring the refresh:", err);
    return { honour: true };
  }
}
