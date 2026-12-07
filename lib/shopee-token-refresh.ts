/**
 * The refresh protocol behind getValidAccessToken() (lib/shopee-auth.ts),
 * with every side effect injected so it can be tested on bare `node --test`.
 *
 * WHY THIS EXISTS (finding 2026-12-08). Shopee's refresh_token is SINGLE-USE
 * and rotates on every refresh. The old code refreshed, then saved, with
 * nothing in between:
 *   - if the save failed (network blip, timeout, function killed) the new
 *     pair existed only in memory, the DB still held the spent token, and
 *     every later call — order delivery, chat sweep, follow-up, boost — failed
 *     until someone re-authorised the shop by hand;
 *   - four independent serverless jobs now call this, and two overlapping
 *     inside the 15-minute window both refreshed with the same stored token,
 *     so one of them burned the other's.
 *
 * Now:
 *   1. CLAIM the refresh with a conditional update on `updated_at` (the value
 *      just read). Postgres serialises the two updates, so only one caller
 *      wins; no migration needed.
 *   2. A LOSER does not refresh. It re-reads: if the winner has saved a new
 *      token it uses that; if the old access token has not actually expired
 *      yet (the 15-min buffer is early on purpose) it uses that; otherwise it
 *      waits briefly for the winner and re-reads.
 *   3. The WINNER refreshes, then saves with retries. If every save fails it
 *      logs the new pair ENCRYPTED (never plaintext) so it can be recovered
 *      from the logs with ACCOUNTS_ENCRYPTION_KEY, then throws.
 *
 * THE CLAIM IS A LEASE (review 2026-12-08). Moving updated_at alone did not
 * lock anyone out: a caller that read the row AFTER the winner's claim saw
 * the new updated_at, claimed on it, and refreshed with the same single-use
 * refresh token while the winner's refresh was still in flight. So a row whose
 * access token is inside the refresh buffer AND whose updated_at is younger
 * than CLAIM_LEASE_MS is treated as "a refresh is running": the caller goes
 * straight to the wait path and never claims. (A successful save also moves
 * updated_at, but it leaves a fresh 4-hour token, which returns before this
 * check.) The lease is longer than the refresh timeout plus every save retry,
 * so a live winner always finishes inside it.
 *
 * A winner that dies after claiming but before refreshing leaves the stored
 * refresh token unspent; once its lease is older than CLAIM_LEASE_MS the next
 * caller claims and refreshes normally. A winner that dies between Shopee's
 * answer and the save is the one window this cannot close without moving the
 * refresh into the database itself.
 */

export interface StoredTokenRow {
  shopId: number;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
  /** Raw `updated_at` exactly as read — the claim compares against it. */
  updatedAt: string;
}

export interface RefreshDeps {
  read: () => Promise<StoredTokenRow | null>;
  /** Conditional update: true only if THIS caller moved updated_at. */
  claim: (shopId: number, expectedUpdatedAt: string) => Promise<boolean>;
  refresh: (
    refreshToken: string,
    shopId: number,
  ) => Promise<{ accessToken: string; refreshToken: string; expireIn: number }>;
  save: (shopId: number, accessToken: string, refreshToken: string, expireIn: number) => Promise<void>;
  /** For the last-resort recovery log line. Must not return plaintext. */
  encrypt: (plain: string) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

/** Refresh when the access token is this close to expiry. */
export const REFRESH_BUFFER_MS = 15 * 60 * 1000;
/** A loser may keep using the old access token until this close to expiry. */
export const STILL_VALID_MARGIN_MS = 30 * 1000;
export const SAVE_ATTEMPTS = 3;
const SAVE_BACKOFF_MS = [0, 250, 1000];
/**
 * Upper bound on one call to Shopee's refresh endpoint (enforced in
 * refreshShopToken, lib/shopee-auth.ts). Normally well under a second.
 */
export const REFRESH_TIMEOUT_MS = 10_000;
/**
 * A claim younger than this means another caller's refresh is (or may be)
 * still running. Covers REFRESH_TIMEOUT_MS + the save retries with room to
 * spare; only a dead winner ever holds it to the end.
 */
export const CLAIM_LEASE_MS = 30_000;
/**
 * How long a loser waits for the winner's save, in total (LOSER_POLLS x
 * LOSER_POLL_MS = 15 s): at least the refresh timeout plus the save retries,
 * so a slow but live refresh is waited out instead of failing every caller.
 */
const LOSER_POLLS = 30;
const LOSER_POLL_MS = 500;

/**
 * True when `updatedAt` is a claim (or save) made less than CLAIM_LEASE_MS
 * ago. Unparseable values are never a lease. A timestamp far in the future
 * (clock skew beyond the lease) is ignored rather than trusted, so a bad
 * clock cannot hold the lease indefinitely.
 */
export function claimLeaseActive(updatedAt: string, nowMs: number): boolean {
  const at = Date.parse(updatedAt);
  if (!Number.isFinite(at)) return false;
  const age = nowMs - at;
  return age > -CLAIM_LEASE_MS && age < CLAIM_LEASE_MS;
}

export async function getValidAccessTokenWith(deps: RefreshDeps): Promise<string> {
  const stored = await deps.read();
  if (!stored) {
    throw new Error(
      "No Shopee shop token on file — complete the authorization flow first (see /api/admin/shopee/auth-url).",
    );
  }

  if (stored.accessTokenExpiresAt.getTime() - deps.now() > REFRESH_BUFFER_MS) {
    return stored.accessToken;
  }

  // Someone claimed moments ago and has not saved yet: their refresh is in
  // flight with the stored refresh token. Claiming again would spend that
  // single-use token a second time.
  if (claimLeaseActive(stored.updatedAt, deps.now())) {
    return waitForOtherRefresh(deps, stored);
  }

  const won = await deps.claim(stored.shopId, stored.updatedAt);
  if (!won) {
    // Fail-safe: if updated_at did NOT move, nobody else claimed — the guard
    // itself matched nothing (e.g. a timestamp format mismatch). Refreshing
    // unguarded, as the code did before, beats locking the shop out.
    const check = await deps.read();
    if (check && check.updatedAt === stored.updatedAt && check.accessToken === stored.accessToken) {
      deps.log(
        `[shopee-auth] refresh claim matched no row although updated_at is unchanged; ` +
          `refreshing without the concurrency guard. Check the claim filter.`,
      );
    } else {
      return waitForOtherRefresh(deps, stored);
    }
  }

  const refreshed = await deps.refresh(stored.refreshToken, stored.shopId);

  let lastError: unknown = null;
  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
    if (SAVE_BACKOFF_MS[attempt]) await deps.sleep(SAVE_BACKOFF_MS[attempt]);
    try {
      await deps.save(stored.shopId, refreshed.accessToken, refreshed.refreshToken, refreshed.expireIn);
      return refreshed.accessToken;
    } catch (err) {
      lastError = err;
    }
  }

  // Every save failed. The old refresh token is already spent at Shopee, so
  // this pair is the ONLY way back in short of re-authorising the shop.
  let recovery = "(could not encrypt the new pair for the log)";
  try {
    recovery =
      `access_token_enc=${await deps.encrypt(refreshed.accessToken)} ` +
      `refresh_token_enc=${await deps.encrypt(refreshed.refreshToken)} ` +
      `expire_in=${refreshed.expireIn}`;
  } catch {
    /* keep the placeholder; never fall back to plaintext */
  }
  deps.log(
    `[shopee-auth] ACTION REQUIRED — refreshed the shop token but could not SAVE it ` +
      `(${lastError instanceof Error ? lastError.message : String(lastError)}). The stored refresh ` +
      `token is now spent. Recover by writing these ENCRYPTED values into shopee_auth for ` +
      `shop_id=${stored.shopId} (same AES key as steam_accounts): ${recovery}`,
  );
  throw new Error(
    `Shopee token refreshed but not saved: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function waitForOtherRefresh(deps: RefreshDeps, original: StoredTokenRow): Promise<string> {
  for (let poll = 0; poll <= LOSER_POLLS; poll++) {
    if (poll > 0) await deps.sleep(LOSER_POLL_MS);
    const now = deps.now();
    const current = await deps.read();
    if (current && current.accessToken !== original.accessToken) return current.accessToken;
    if (current && current.accessTokenExpiresAt.getTime() - now > STILL_VALID_MARGIN_MS) {
      // Not refreshed yet, but the old token is still genuinely valid.
      return current.accessToken;
    }
  }
  throw new Error(
    "Shopee access token expired and another request's refresh did not finish in time; retry shortly.",
  );
}
