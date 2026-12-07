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
 * the cooldown wins; the losers delete their rows.
 *
 * WHY THE CLAIM ROW HAS A DETERMINISTIC ID (review 2026-12-08). "Earliest
 * visible claim wins" alone is not atomic in Postgres: created_at is the
 * statement START time but a row is visible only after COMMIT, so request A
 * (earlier created_at, slower commit) and request B (later, faster) can each
 * see itself as earliest and both be honoured, spending two redemptions on
 * one double-click. So the claim row's primary key is derived from (bucket,
 * REFRESH_COOLDOWN_MS slot): a second claim in the same slot hits the PK and
 * gets 23505, which Postgres decides atomically. The earliest-claim read
 * still runs, to catch a claim from the PREVIOUS slot inside the sliding
 * window.
 *
 * REMAINING RACE (needs a migration, owner action): two claims that straddle
 * a slot boundary AND commit out of order can still both be honoured. A
 * pg_advisory_xact_lock RPC or a unique (bucket, slot) index would close it.
 *
 * Fails OPEN (honours the refresh) on any database error, which is exactly
 * the behaviour before the cooldown existed.
 */
import { createHash } from "node:crypto";
import { REFRESH_COOLDOWN_MS, refreshRetryAfterSeconds } from "./lookup-input.ts";

export const REFRESH_BUCKET_PREFIX = "refresh:";
export const REFRESH_CLAIM_OUTCOME = "refresh";

export function refreshBucketFor(site: string, supplierOrderId: string): string {
  return `${REFRESH_BUCKET_PREFIX}${site.trim().toLowerCase()}:${supplierOrderId
    .trim()
    .toLowerCase()
    .slice(0, 64)}`;
}

/**
 * The claim row's primary key for this bucket and cooldown slot: a UUID
 * derived from sha256(bucket, slot), so every claim in one slot collides on
 * lookup_attempts' primary key. Version/variant bits set so it is a
 * well-formed (name-based) UUID.
 */
export function refreshClaimIdFor(bucket: string, nowMs: number): string {
  const slot = Math.floor(nowMs / REFRESH_COOLDOWN_MS);
  const h = createHash("sha256").update(`${bucket}|${slot}`).digest("hex").slice(0, 32).split("");
  h[12] = "5";
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const x = h.join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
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
      .insert({
        id: refreshClaimIdFor(bucket, nowMs),
        ip: bucket,
        order_id: null,
        outcome: REFRESH_CLAIM_OUTCOME,
      })
      .select("id");
    if (insertError) {
      if ((insertError as { code?: string }).code === "23505") {
        // Someone already claimed this slot (decided atomically by the PK).
        const slotStartMs = Math.floor(nowMs / REFRESH_COOLDOWN_MS) * REFRESH_COOLDOWN_MS;
        return { honour: false, retryAfterSeconds: refreshRetryAfterSeconds(slotStartMs, nowMs) };
      }
      throw insertError;
    }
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
