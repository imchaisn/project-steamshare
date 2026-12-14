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
 *
 * RELEASE AND TAKEOVER (review 2026-12-08, second pass). Nothing used to give
 * the lease back, so one failed refresh (a Shopee error, the timeout, the
 * network) or a claim whose answer was lost held every caller in the wait
 * path for the whole lease, and a waiter never re-checked it. Now:
 *   - the claim writes a timestamp THIS caller chose (claimAt), so the caller
 *     can undo exactly its own claim: if the claim or the refresh throws, the
 *     lease is released by putting updated_at back to the value it replaced,
 *     conditional on it still being claimAt; the next caller claims at once;
 *   - a waiter re-reads updated_at on every poll, and once the lease has
 *     lapsed (or been released) with the old token still in place it takes
 *     the claim path itself, once (depth-bounded), instead of waiting out its
 *     whole budget and throwing.
 * A lease is NOT released after Shopee answered but every save failed: the
 * stored refresh token is spent then, and the recovery log line is the way
 * back.
 *
 * claimAt IS UNIQUE PER CALLER (review 2026-12-08, third pass). It used to be
 * a millisecond ISO string, so two callers that read the same expired row in
 * the same millisecond wrote the same claimAt: if the loser's claim request
 * threw, its release (`where updated_at = claimAt`) matched the WINNER's
 * claim and erased a live lease, inviting a second refresh with the same
 * single-use token. Postgres timestamptz keeps microseconds, so claimAt now
 * carries three random sub-millisecond digits (see uniqueClaimAt).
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
  /**
   * Conditional update `set updated_at = claimAt where updated_at =
   * expectedUpdatedAt`: true only if THIS caller moved updated_at.
   */
  claim: (shopId: number, expectedUpdatedAt: string, claimAt: string) => Promise<boolean>;
  /**
   * Give a lease back: `set updated_at = restoreTo where updated_at =
   * claimAt`. Resolves true only if a row matched (our claim was there and
   * is now undone); false when there was nothing to release (the claim never
   * applied, or updated_at has already moved on). Best effort; may throw
   * (the caller logs and carries on).
   */
  release: (shopId: number, claimAt: string, restoreTo: string) => Promise<boolean>;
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
 *
 * 25 s, not 10 s (review 2026-12-08, second pass): the refresh token is
 * single-use, so aborting a refresh that Shopee completes late throws away
 * the only new pair and leaves the stored token spent (shop locked out until
 * re-authorised). The timeout only exists to stop a call that never answers
 * from holding its caller until the function is killed; it is sized to the
 * callers' budgets (the cron routes run for up to 60 s), not to the usual
 * sub-second answer.
 */
export const REFRESH_TIMEOUT_MS = 25_000;
/**
 * A claim younger than this means another caller's refresh is (or may be)
 * still running. Covers REFRESH_TIMEOUT_MS + the save retries (~1.25 s of
 * backoff plus three writes) with room to spare; only a dead winner ever
 * holds it to the end, and a failed one releases it at once.
 */
export const CLAIM_LEASE_MS = 45_000;
/**
 * How long a loser waits for the winner's save, in total (LOSER_POLLS x
 * LOSER_POLL_MS = 30 s): at least the refresh timeout, so a slow but live
 * refresh is waited out instead of failing every caller. A released or
 * lapsed lease ends the wait early (takeover).
 */
const LOSER_POLLS = 60;
const LOSER_POLL_MS = 500;
export const LOSER_WAIT_MS = LOSER_POLLS * LOSER_POLL_MS;
/** A waiter takes the claim path itself at most this many times. */
const MAX_TAKEOVERS = 1;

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

/**
 * A claim timestamp no other caller will write: the millisecond ISO time of
 * `nowMs` plus three random microsecond digits (`...12.345678Z`). Postgres
 * timestamptz stores microseconds, Date.parse (claimLeaseActive) accepts the
 * extra digits, and two callers in the same millisecond collide only 1 time
 * in 1000 instead of always. `random` is injectable for tests.
 */
export function uniqueClaimAt(nowMs: number, random: () => number = Math.random): string {
  const iso = new Date(nowMs).toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const micros = String(Math.min(999, Math.floor(random() * 1000))).padStart(3, "0");
  return `${iso.slice(0, -1)}${micros}Z`;
}

export interface RefreshOptions {
  /**
   * Refresh even though the access token is far from expiry. Used by the
   * daily keep-alive sweep (refreshQuietShopTokens, lib/shopee-auth.ts) for a
   * quiet shop whose REFRESH token is ageing. It goes through the same claim,
   * lease, release and save-retry path as every other caller, so it can never
   * spend the single-use refresh token at the same moment as a webhook or a
   * cron (merge of master's second-shop sweep, 2026-12-14).
   *
   * A forced refresh NEVER waits: if another caller holds the lease (or wins
   * the claim) it throws RefreshBusyError at once. The sweep runs under a 60 s
   * function limit, and waiting out a lease (up to LOSER_WAIT_MS) and then
   * refreshing (up to REFRESH_TIMEOUT_MS) could get it killed between Shopee's
   * answer and the save, spending the token. A busy shop has days of refresh
   * token left; the next run tries again. So a forced call that RESOLVES has
   * refreshed and saved through its own claim.
   */
  force?: boolean;
}

/** A forced refresh found another refresh in progress and did nothing. */
export class RefreshBusyError extends Error {
  constructor(shopId: number) {
    super(`another token refresh for shop ${shopId} is in progress; skipped, retried next run`);
    this.name = "RefreshBusyError";
  }
}

export async function getValidAccessTokenWith(
  deps: RefreshDeps,
  opts: RefreshOptions = {},
): Promise<string> {
  return attempt(deps, 0, opts.force === true);
}

async function attempt(deps: RefreshDeps, takeovers: number, force = false): Promise<string> {
  const stored = await deps.read();
  if (!stored) {
    throw new Error(
      "No Shopee shop token on file — complete the authorization flow first (see /api/admin/shopee/auth-url).",
    );
  }

  if (!force && stored.accessTokenExpiresAt.getTime() - deps.now() > REFRESH_BUFFER_MS) {
    return stored.accessToken;
  }

  // Someone claimed moments ago and has not saved yet: their refresh is in
  // flight with the stored refresh token. Claiming again would spend that
  // single-use token a second time.
  if (claimLeaseActive(stored.updatedAt, deps.now())) {
    if (force) throw new RefreshBusyError(stored.shopId);
    return waitForOtherRefresh(deps, stored, takeovers, force);
  }

  const claimAt = uniqueClaimAt(deps.now());
  let won: boolean;
  try {
    won = await deps.claim(stored.shopId, stored.updatedAt, claimAt);
  } catch (err) {
    // The update may have applied with only the answer lost: undo exactly our
    // own claim (if it is there) so nobody waits out a lease nobody holds.
    await releaseLease(deps, stored, claimAt, err, "claim");
    throw err;
  }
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
      if (force) throw new RefreshBusyError(stored.shopId);
      return waitForOtherRefresh(deps, stored, takeovers, force);
    }
  }

  let refreshed: Awaited<ReturnType<RefreshDeps["refresh"]>>;
  try {
    refreshed = await deps.refresh(stored.refreshToken, stored.shopId);
  } catch (err) {
    // Only a claim we actually made is ours to give back (the fail-safe path
    // above wrote nothing).
    if (won) await releaseLease(deps, stored, claimAt, err, "refresh");
    throw err;
  }

  let lastError: unknown = null;
  for (let saveTry = 0; saveTry < SAVE_ATTEMPTS; saveTry++) {
    if (SAVE_BACKOFF_MS[saveTry]) await deps.sleep(SAVE_BACKOFF_MS[saveTry]);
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

/**
 * Undo this caller's claim after the claim or the refresh threw. Logs the
 * claim timestamp either way. `stage` says what threw: only a failed REFRESH
 * may have been completed by Shopee (a timeout it answered late), so only
 * that stage carries the "re-authorise if later refreshes fail" hint — on the
 * claim stage no refresh was ever sent. Never throws.
 */
async function releaseLease(
  deps: RefreshDeps,
  stored: StoredTokenRow,
  claimAt: string,
  cause: unknown,
  stage: "claim" | "refresh",
): Promise<void> {
  const why = cause instanceof Error ? cause.message : String(cause);
  const what =
    stage === "claim"
      ? `token refresh claim at ${claimAt} failed before any refresh was sent (${why})`
      : `token refresh claimed at ${claimAt} failed (${why})`;
  const hint =
    stage === "refresh"
      ? ` If later refreshes fail with an invalid refresh_token, Shopee completed this one and ` +
        `the shop must be re-authorised.`
      : "";
  try {
    const released = await deps.release(stored.shopId, claimAt, stored.updatedAt);
    deps.log(
      released
        ? `[shopee-auth] ${what}; lease released so the next caller can retry.${hint}`
        : `[shopee-auth] ${what}; nothing to release (the claim was not applied, or updated_at ` +
            `has already moved on). If it was applied later, other callers wait until it lapses ` +
            `(${CLAIM_LEASE_MS} ms).${hint}`,
    );
  } catch (err) {
    deps.log(
      `[shopee-auth] ${what} and the lease could not be released ` +
        `(${err instanceof Error ? err.message : String(err)}); other callers wait until it ` +
        `lapses (${CLAIM_LEASE_MS} ms).${hint}`,
    );
  }
}

async function waitForOtherRefresh(
  deps: RefreshDeps,
  original: StoredTokenRow,
  takeovers: number,
  force = false,
): Promise<string> {
  for (let poll = 0; poll <= LOSER_POLLS; poll++) {
    if (poll > 0) await deps.sleep(LOSER_POLL_MS);
    const now = deps.now();
    const current = await deps.read();
    if (current && current.accessToken !== original.accessToken) return current.accessToken;
    if (current && current.accessTokenExpiresAt.getTime() - now > STILL_VALID_MARGIN_MS) {
      // Not refreshed yet, but the old token is still genuinely valid.
      return current.accessToken;
    }
    if (
      poll > 0 &&
      current &&
      takeovers < MAX_TAKEOVERS &&
      !claimLeaseActive(current.updatedAt, now)
    ) {
      // The winner released its lease (failed) or died and let it lapse, and
      // the token is still the old one: nobody is refreshing. Claim it.
      return attempt(deps, takeovers + 1, force);
    }
  }
  throw new Error(
    "Shopee access token expired and another request's refresh did not finish in time; retry shortly.",
  );
}
