/**
 * Validate the /api/lookup request body BEFORE it reaches the rate limiter or
 * the database.
 *
 * WHY. The route used to pass `body.orderId` along untyped. A JSON array or
 * number made normalizeOrderKey() return null, so the PER-ORDER bucket — the
 * primary control — was silently skipped and only the per-IP bucket applied;
 * yet the same value still resolved the order, because PostgREST stringifies
 * `["X"]` to `X` in an eq filter (finding 2026-12-08). Every field is now
 * required to be a string when present, and only the trimmed string is passed
 * on, so the value that is rate-limited is exactly the value that is looked up.
 *
 * No imports: must stay loadable on bare `node --test`.
 */

export type LookupPhase = "credentials" | "code";

export interface LookupInput {
  /** Trimmed. Undefined when absent or blank — the route answers 400. */
  orderId?: string;
  phase: LookupPhase;
  refresh: boolean;
  username?: string;
  gameId?: string;
}

export type ParsedLookupBody =
  | { ok: true; value: LookupInput }
  | { ok: false; error: string };

const STRING_FIELDS = ["orderId", "username", "gameId"] as const;

function trimmedOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const t = value.trim();
  return t ? t : undefined;
}

export function parseLookupBody(raw: unknown): ParsedLookupBody {
  const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<
    string,
    unknown
  >;

  for (const field of STRING_FIELDS) {
    const v = body[field];
    if (v !== undefined && v !== null && typeof v !== "string") {
      return { ok: false, error: `${field} must be a string` };
    }
  }

  return {
    ok: true,
    value: {
      orderId: trimmedOrUndefined(body.orderId as string | undefined),
      phase: body.phase === "credentials" ? "credentials" : "code",
      refresh: body.refresh === true,
      username: trimmedOrUndefined(body.username as string | undefined),
      gameId: trimmedOrUndefined(body.gameId as string | undefined),
    },
  };
}

/**
 * Minimum gap between two supplier fetches for one SUPPLIER ORDER before a
 * `refresh: true` is honoured again.
 *
 * WHY (finding 2026-12-08): `refresh` bypasses the cache and always spends a
 * supplier redemption, and a supplier order holds only ~5-6 — shared by every
 * game behind it. A refresh loop could lock every buyer on that supplier
 * order out.
 *
 * REVIEW 2026-12-08: it was 60 s — the same as the code cache's TTL — so a
 * buyer who logged in again and pressed "get the newest code" within a minute
 * was served the cached, already-rejected code with no explanation. It is now
 * well under the cache TTL, just enough to stop a tight loop, and a refused
 * refresh is ANSWERED (429 with the seconds to wait) instead of silently
 * served from cache. It is keyed on the supplier order, not the GameShare
 * order, and claimed per REFRESH_COOLDOWN_MS slot through lookup_attempts'
 * primary key (lib/refresh-claim.ts). REMAINING RACE: two claims straddling
 * a slot boundary that commit out of order can both be honoured; closing it
 * needs a migration (advisory-lock RPC or a unique (bucket, slot) index).
 */
export const REFRESH_COOLDOWN_MS = 15_000;

export function shouldHonourRefresh(
  requested: boolean,
  lastFetchAtMs: number | null,
  nowMs: number,
): boolean {
  if (!requested) return false;
  if (lastFetchAtMs === null) return true;
  return nowMs - lastFetchAtMs > REFRESH_COOLDOWN_MS;
}

/** Whole seconds until a refresh after `lastAtMs` is allowed again (>= 1). */
export function refreshRetryAfterSeconds(lastAtMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil((lastAtMs + REFRESH_COOLDOWN_MS - nowMs) / 1000));
}
