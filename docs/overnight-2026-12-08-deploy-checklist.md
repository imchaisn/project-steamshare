# Deploy checklist: overnight branch 2026-12-08

**Branch:** `claude/credit-spend-automation-deadline-dced34`. **Base:** `master` at `206d5bc` (PR #5).
**Written:** 2026-12-08 01:30 +07:00 by the deploy-readiness critic, overnight, owner asleep.
**Status: NOTHING HERE IS DEPLOYED.** Nobody pushed, merged, migrated or wrote to anything live.

Tags follow TEAM.md section 7: `FACT-V` means I ran or read it tonight. `FACT-S` means a repo file
says so. `ASSUMPTION` means I inferred it. `UNVERIFIED` means it has to be checked before anyone
relies on it.

What this doc covers: the five commits in `git log 206d5bc..HEAD` and the **uncommitted round-3
fixes in the working tree** (13 modified files, listed in section 1.6). Those round-3 fixes are
**not committed**. They must be committed and re-reviewed before anything merges, because the
committed `fe84853` alone still has the three round-3 problems (section 1.6).

---

## 0. Verdict, in short

| Ship order | What | Owner's eyes needed? |
|---|---|---|
| **1. Safe first** | `3fe165d` CI and test scripts, `f9c05dd` docs | No. Neither one changes runtime code. |
| **2. Safe, buyer-visible** | `eec5b59` buyer-site redesign | A 5-minute look on a phone after deploy |
| **3. Owner review, then ship together** | `5488bd3` + `fe84853` + the round-3 working tree (fulfilment, lookup, follow-up, chat sweep, token refresh, admin login) | **Yes.** These touch money, credentials and the Shopee token. |
| **Do NOT ship as-is** | `fe84853` without the round-3 working-tree fixes | Known-device marker had unlimited guessing, lasted 180 days and survived logout. A failed token refresh held the lease for 30 s and waiters never took over. |
| **Do NOT commit to the public repo without review** | `docs/listing-copy-proposals-2026-12.md`, `docs/shorts-traffic-pipeline.md` (untracked) | Yes. See section 5. |

Can the batches be split? `FACT-V` (`git merge-tree`, no checkout): `3fe165d` and `f9c05dd` each
cherry-pick cleanly onto `206d5bc`. `eec5b59` is the first commit on the branch, so it can ship
alone. The working-tree `app/page.tsx` fix (retry after a deferred refresh) needs `5488bd3`/`fe84853`
(the `refreshDeferred` answer from `/api/lookup`), so it ships with batch 3, not with the redesign.

---

## 1. Every change: what it does, risk, verify after deploy, roll back

The standard post-deploy check is `/ss-verify-live`. That skill is not built yet (TEAM.md section 7),
so run it by hand:
**V0** `GET https://www.gameshare.space/api/health` returns 200.
**V1** One real lookup on a TOTP test order (ids are in `local/`, never in this file): the credentials
phase returns a card, then Get Code returns a 5-character code.
**V2** Get Code again about 35 s later returns a **different** code. That proves the code is live
TOTP, not a cached value.
Record the result as a dated `FACT-V` line in CHECKPOINT.md. **Never exercise supplier-code test
orders.** Each supplier order allows only about 5-6 redemptions (CHECKPOINT).

**Rolling back any batch.** In the Vercel dashboard, open Deployments, pick the last good production
deployment (the `206d5bc` build) and choose Instant Rollback / Promote. Alternatively, `git revert`
the merge on `master` and push. **No batch needs a migration** (`FACT-V`: `git diff 206d5bc` touches
nothing under `supabase/` or `scripts/`), so every rollback is code only. The data the new code
writes is listed under each change.

### 1.1 `eec5b59` Buyer-site redesign

- **What:** new shared `SiteHeader`/`SiteFooter`/`Icons`. New look for `/`, `/games`, `/terms` and
  `/tutorial`. Phone-first lookup, a step strip, a boxed Guard code, and a new display font
  (`Bricolage_Grotesque` via `next/font/google`, fetched at build time). The lookup still has one
  input, the order id, and still uses the same API contract.
- **Risk to live buyers: low to medium.** It is UI only, but `/` is the page every buyer uses to get
  credentials. If the page is broken, buyers cannot get their accounts even while `/api/lookup` stays
  healthy, and **health checks will not catch it** (TEAM.md C10′).
- **Verify:** V0-V2 **in the browser UI, on a phone-width screen**, not with curl. Load `/games`,
  `/terms` and `/tutorial`. The browser console should show no errors. Press each copy button once.
- **Wording:** the `/tutorial` text "runs offline forever on that PC" is **not new**. `FACT-V`: it
  appears twice on `206d5bc`. It is still owner action 8.
- **Roll back:** Vercel rollback. It writes no data.

### 1.2 `5488bd3` + `fe84853` Fulfilment: disputed orders, cancel revoke, partial delivery

- **What:**
  - `IN_CANCEL` and `TO_RETURN` count as **disputed**. The webhook returns 200, allocates nothing,
    sends nothing, does not ship, and logs `ACTION REQUIRED`.
  - A `CANCELLED` push sets `orders.verified=false` on the order's **automated** row, so
    `/api/lookup` stops serving it.
  - `fulfillOrder()` writes a placeholder `order_games` line (`account_game_id` null) for every item
    it could not serve, and repairs half-written rows on retry.
  - Signed pushes are logged whole in `shopee_push_log`. Unsigned pushes, and pushes over 64 KB, are
    logged as their size plus a 256-character prefix.
- **Risk to live buyers: medium.** This is the path that delivers paid orders.
  - A buyer who opens a cancel request **before** the push is handled gets nothing until the request
    is rejected. That is intended. The order still needs a human decision in Seller Centre.
  - A real CANCELLED push un-verifies the row, so a refunded buyer loses access. That is also
    intended. Hand-made orders are never touched.
  - `UNVERIFIED`: whether a finished return-refund ends in `CANCELLED` (owner action 9). If it ends in
    another status, that buyer keeps access.
- **Verify (mostly passive; you cannot safely trigger a dispute):**
  - V0-V2.
  - On the **next real paid order**, Vercel logs show the normal delivery and `shopee_push_log` gets a
    full row with `signature_valid=true`.
  - Then run `node scripts/reconcile-shopee-orders.mjs` (read-only). It should report a game line for
    every game bought.
  - On the next cancel request, look for `ACTION REQUIRED — ordersn=... is IN_CANCEL` in the logs.
  - After a CANCELLED push, a read-only query on that order's `orders` row shows `verified=false`.
- **Roll back:** Vercel rollback. **Data that stays after a rollback:**
  - `verified=false` on cancelled orders. That is the desired state.
  - Placeholder `order_games` lines with a null `account_game_id`. The schema allows null, and
    `lib/shopee.ts` is unchanged on this branch, so lookup reads these lines the same way. But
    `UNVERIFIED`: how `206d5bc`'s `fulfillOrder()` treats a placeholder line when a push is retried.
  - After a rollback, disputed orders get delivered again (the old behaviour).

### 1.3 `5488bd3` + `fe84853` Lookup hardening

- **What:**
  - The request body is strictly typed (`lib/lookup-input.ts`). Every field must be a string, or the
    request gets a 400 recorded as a failure.
  - The attempt row is reserved **before** the rate-limit check, so parallel bursts count each other.
  - A forced refresh on a **supplier** order is claimed atomically (`lib/refresh-claim.ts`). Inside
    `REFRESH_COOLDOWN_MS` it is refused with HTTP 429 `refreshDeferred` and a wait time. TOTP refreshes
    are never gated.
- **Doc drift:** CHECKPOINT ("What changed", item 2) says the cooldown is **60 s**. The code says
  **15 s**: `FACT-V`, `REFRESH_COOLDOWN_MS = 15_000` in `lib/lookup-input.ts`. Fix CHECKPOINT.
- **Risk: low to medium.**
  - A buyer pressing "new code" twice quickly on a supplier order now sees a wait message instead of
    a code. The working-tree `app/page.tsx` makes the "Try again" button re-request a forced refresh,
    so the buyer is not served the cached code that Steam rejected.
  - A legitimate client that sends a non-string field now gets a 400. Only our own page calls this
    route (`ASSUMPTION`).
- **Verify:** V0-V2. Then send one malformed request, `POST /api/lookup {"orderId":["x"]}`, which
  should return 400. Do it once only, because each failure costs triple weight against your IP
  bucket. **Do not** test the refresh cooldown on a supplier test order, since it spends redemptions.
- **Roll back:** Vercel rollback. Reserved rows in `lookup_attempts` age out of the 15-minute window
  by themselves.

### 1.4 `5488bd3` + `fe84853` + working tree: post-delivery follow-up

- **What:**
  - The check-in is skipped for orders in cancel or return (`followUpStatusDecision()`).
  - The order detail is read **before** the claim.
  - No new row is claimed after `FOLLOW_UP_RUN_BUDGET_MS` (60 s − 40 s = 20 s into the run).
  - Working tree: a failure before the claim now counts an attempt (`recordPreClaimFailure`, only
    while `follow_up_sent_at` is null), so the 3-attempt cap retires rows that can never succeed.
- **Risk: low.** The worst outcome is a follow-up that is late or skipped. A buyer cannot lose access
  through this path.
- **Verify:** after the next cron (`vercel.json` `0 4 * * *` UTC, which is 12:00 MYT), read the run's
  JSON summary in the Vercel logs. Then run a read-only query: no `orders` row should still hold
  `FOLLOW_UP_CLAIM_MARKER`, and `follow_up_attempts` should rise on rows that were skipped.
- **Gap (low):** `FOLLOW_UP_SEND_WORST_CASE_MS = 40 s` assumes the send's token read is quick. With
  the new token timings (25 s refresh timeout, 30 s waiter budget), a send whose token read hits a
  refresh can run past 40 s. The claim marker would then show it. A token is valid for about 4 h, so
  this should be rare (`ASSUMPTION`).
- **Roll back:** Vercel rollback. Attempt counts and error text stay in the rows, which does no harm.

### 1.5 `5488bd3` Chat sweep

- **What:** a failed send stays with its conversation, the reply limit counts replies rather than
  reads, and reads are paged.
- **Risk: low to medium.** This code sends messages to buyers.
- **Verify:** the next GitHub Actions `chat-sweep` run (it really fires every ~5-26 h, owner action 6).
  Read the summary in the Actions log. The number of replies should not exceed the number of buyers
  who wrote in.
- **Roll back:** Vercel rollback.

### 1.6 Token refresh: `5488bd3` + `fe84853` + working tree

- **What:** the single-use Shopee refresh token is protected by a claim lease on
  `shopee_auth.updated_at`. Working tree (round 3):
  - the claim writes a timestamp the caller chose (`claimAt`);
  - a failed claim or refresh **releases** the lease;
  - a waiter re-reads on every poll and **takes over once** after the lease lapses;
  - `REFRESH_TIMEOUT_MS` goes from 10 s to **25 s**, `CLAIM_LEASE_MS` from 30 s to **45 s**, and the
    waiter budget from 15 s to **30 s**.
- **Risk to live buyers: HIGH if wrong.** A spent refresh token locks the shop out of the Open API
  until the owner re-authorises. Until then nothing fulfils, ships or sends chat.
- **What needs your eyes:**
  1. **Webhook time limit, `UNVERIFIED`.** `app/api/webhooks/shopee/route.ts` sets no `maxDuration`
     (`FACT-V`). Only the cron routes (60 s) and lookup (35 s) set one. In the worst case, a webhook
     request now waits 30 s, then takes over and refreshes for up to 25 s. Check the project's
     function duration setting in Vercel. If it is the old 10 s Hobby default, a webhook that hits an
     expired token is killed mid-wait, and Shopee retries the push. The delivery latches should make a
     retry safe (`ASSUMPTION`), but the push ACK may also be late for Shopee's own timeout
     (`UNVERIFIED`).
  2. **Release after a timeout.** If Shopee completes a refresh after our 25 s abort, the stored
     token is already spent. Releasing the lease then lets the next caller try that spent token. The
     log line says to re-authorise. That is the right call, but it means a slow Shopee call can still
     lock the shop.
- **Verify:** a Shopee access token lasts about 4 h, so a refresh will happen within 4 h of the
  deploy.
  - Run read-only SQL: `select shop_id, updated_at, access_token_expires_at, refresh_token_expires_at
    from shopee_auth;` (never select the token columns). `access_token_expires_at` should move forward.
  - The Vercel logs should show no `invalid refresh_token`, `lease could not be released` or
    `refresh did not finish in time`.
  - The next real order should deliver.
- **Roll back:** Vercel rollback. The table shape is unchanged, and the old code reads the row as
  before.

### 1.7 Admin login throttle, session expiry, logout, known-device marker

- **What:**
  - `lib/login-throttle.ts` sets a per-IP cap of 10 failures per 15 min (IPv6 counted per /64).
  - The shared caps depend on the caller's tier (working tree): `untrusted` 100 in `login:*`,
    `device` 20 in `login:kd`, `api` none.
  - Session expiry (30 days, 5 minutes of future skew) is now enforced on the server.
  - New `POST /api/auth/logout`, which clears the session and, in the working tree, the marker.
  - Working tree: the known-device marker lasts **30 days, sliding**. `proxy.ts` re-issues it on every
    `GET /admin*` made with a valid session. It can be revoked through `KNOWN_DEVICE_GENERATION`.
  - `lookup_attempts` is reused, so no migration is needed. The throttle **fails open** on database
    errors.
- **Risk: medium for the owner, none for buyers.** The failure mode is the owner locked out of
  `/admin` by a password spray.
- **First-login known-device note (important):**
  - The deploy does **not** log you out. Old session cookies keep the same format, and the server-side
    30-day check matches the Max-Age the browser already had (round-3 review, confirmed).
  - With the **committed** `fe84853` only, the marker was minted on a successful login and nowhere
    else. An owner with a still-valid session would never get one, and could be locked out once the
    session expired during a spray.
  - With the **working-tree** fix, simply **opening `/admin` once after the deploy** issues the marker.
  - Belt and braces: after the deploy, open `/admin` on each device you use. On the one you use most,
    log in once fresh.
- **Escape hatch, if locked out anyway:** send `DELETE /api/admin/rate-limit?ip=login:*` (or
  `login:kd`, `login:<your IPv4>`, or the URL-encoded IPv6 `/64` key) with the header
  `x-api-secret: <API_SECRET>`. A login request carrying that header is itself exempt from both shared
  caps. This is documented in `lib/login-throttle.ts`.
- **Verify:**
  1. Log in at `/admin/login` with the right password. It should return 200. In devtools, look for
     `steamshare_auth` (path `/`) and `steamshare_known_device` (path `/api/auth`, HttpOnly, Secure,
     SameSite=Strict).
  2. Open `/admin`. The response carries a fresh `Set-Cookie` for the marker.
  3. Try one wrong password. It should return 401. Do **not** burn 10.
  4. **There is no logout button in the UI** (`FACT-V`: nothing under `app/` or `components/` calls
     `/api/auth/logout`). To test logout, run this in the devtools console on the site:
     `fetch('/api/auth/logout',{method:'POST'})`. Both cookies should be gone, and `/admin` should
     redirect to login.
- **Roll back:** Vercel rollback. `login:*` rows age out of the window.

### 1.8 `3fe165d` CI and scripts

- **What:**
  - New `typecheck` and `test` npm scripts.
  - `.github/workflows/test.yml` runs `next typegen`, typecheck and the unit tests on every pull
    request and on every push to a non-master branch. It uses no secrets and makes a throwaway
    encryption key.
  - Schedule comments in `chat-sweep.yml` and `shopee-bump.yml` are corrected.
- **Risk: none at runtime.** Vercel does not run the tests (`FACT-S`, CHECKPOINT doc drift note).
- **Verify:** the Actions tab shows "Tests" green on the pushed branch or PR.
  - `UNVERIFIED`: whether master's own tests pass under this workflow if `3fe165d` is cherry-picked
    alone.
  - The workflow pins Node 24. The test command needs Node 22.9 or later.
- **Roll back:** revert the commit.

### 1.9 `f9c05dd` Docs

- **What:** published order ids and usernames are replaced by placeholders, doc drift is fixed, and
  the OWNER ACTIONS list is added. It changes no code.
- **Risk:** none at runtime. **Git history still holds every redacted value** (owner action 1).
  Pushing this commit hides nothing that is already public.
- **Roll back:** not needed.

---

## 2. Pre-deploy gate

| Gate | State |
|---|---|
| `npm run typecheck` | **PASS**, `FACT-V` 2026-12-08 01:24 +07:00, on the working tree (committed + round-3) |
| `npm test` | **PASS, 411/411**, `FACT-V` same run, working tree |
| `npx next typegen` + typecheck in CI | Not run tonight. Runs automatically once the branch is pushed. |
| `next build` | **NOT RUN.** Forbidden tonight. Let the Vercel preview build of the pushed branch prove it, or run it locally before merging. |
| Round-3 fixes committed | **NO.** 13 working-tree files, all uncommitted. Commit, then run tests again. |
| Migrations required | **None.** 0015 and 0016 are optional (owner action 4). The code falls back without them. |
| New env vars required | **None.** One new **optional** variable: `KNOWN_DEVICE_GENERATION` (default empty). Leave it unset. Set or change it only to revoke every known-device marker without rotating `AUTH_SECRET`. |
| Existing env vars the branch relies on | Unchanged: `AUTH_SECRET`, `DASHBOARD_PASSWORD`, `API_SECRET`, `ACCOUNTS_ENCRYPTION_KEY`, `CRON_SECRET`, the Shopee and Supabase variables. `FACT-V`: a diff of the `process.env.*` names shows only `KNOWN_DEVICE_GENERATION` as new. |
| Webhook function duration | **Check in Vercel** (section 1.6, item 1) |
| Preview deployment | `ASSUMPTION`: pushing the branch makes Vercel build a preview. If Preview uses the production Supabase variables, the preview is a second copy of the code running on live data. Crons and webhooks only target production, so the exposure is limited. Do not run lookups against the preview. |

---

## 3. OWNER ACTIONS (copied from CHECKPOINT, plus three from this review)

From CHECKPOINT ("Overnight branch 2026-12-08"):

1. Rotate the passwords of every account whose username was ever published, and treat them as
   compromised until then. A rotation invalidates delivery messages already sent.
2. Un-verify or delete the test orders. An order id alone is a working credential. Pick a test-order
   convention that cannot be derived from anything public.
3. Consider making the repo private.
4. Apply migrations 0015 and 0016 in the Supabase SQL editor (optional, either order).
5. Confirm that `DASHBOARD_PASSWORD` is long and random. This matters more than any throttle.
6. Decide on the chat-sweep schedule (it fires every ~5-26 h, longer than the reply window).
7. Check `get_message`'s default and maximum `page_size` in Shopee.
8. Make the wording calls: "forever" in `/tutorial`, and the "Co-op" genre labels in
   `lib/catalogue.ts`.
9. Confirm which Shopee status a finished return-refund ends in.
10. Review and merge, then run `/ss-verify-live`.

Added by this review:

11. **Commit the round-3 working tree** before any merge, and do not ship `fe84853` without it.
12. **After the deploy, open `/admin` on every device you use** (known-device marker, section 1.7).
    Keep the API_SECRET escape hatch somewhere you can reach.
13. **Check the webhook function's maximum duration in Vercel** against the new worst-case token wait
    of 30 s + 25 s (section 1.6).

---

## 4. What is missing: unverified claims and untested paths

- **Route handlers have no unit tests.** `npm test` covers only `lib/*.test.ts` and
  `lib/code-source/*.test.ts`. The handlers below are untested end to end:
  - `app/api/webhooks/shopee/route.ts` (disputed branch, `revokeCancelledOrder`, partial-delivery
    log);
  - `app/api/lookup/route.ts` (reservation order, 400 path, `refreshDeferred` 429);
  - `app/api/auth/login/route.ts` (tier selection, marker minting);
  - `app/api/auth/logout/route.ts`;
  - `app/api/cron/follow-up/route.ts`;
  - `proxy.ts` (marker re-issue).

  The lib logic under them is tested. The wiring is not.
- **`app/page.tsx` retry behaviour** (working tree) has no test. Check it by hand after the deploy,
  and only on a TOTP order. A supplier order spends redemptions.
- **No `FACT-V` that anything on this branch serves a real buyer.** Every claim in CHECKPOINT's
  overnight section is `FACT-S` (code read and unit tests), not a live run.
- **CHECKPOINT drift:**
  - the refresh cooldown is "60 s" in CHECKPOINT and 15 s in the code;
  - "10 failures per IP and 100 globally" no longer describes the three-tier shared caps;
  - CHECKPOINT does not mention the round-3 changes (sliding marker, logout clearing it, lease
    release and takeover, the 25 s / 45 s / 30 s timings, `KNOWN_DEVICE_GENERATION`).

  Update it when round 3 is committed.
- **Behaviour after a rollback, `UNVERIFIED`:** how `206d5bc`'s `fulfillOrder()` handles an order
  that already has placeholder `order_games` lines.
- **`get_message` paging** (owner action 7) and the return-refund status (owner action 9) are still
  open, so two revoke/loop-guard claims rest on Shopee behaviour nobody has checked.

## 5. Research recommendations that need your Seller Centre login

The `research/` folder is gitignored and local only. The two untracked docs below cite it, so a reader
of the public repo would not see their sources.

- **Do not commit these two docs to the public repo without a read:**
  - `docs/listing-copy-proposals-2026-12.md` holds proposals only. Nothing has been applied to Shopee.
  - `docs/shorts-traffic-pipeline.md` is a design only. No code, account or post exists.
- Seller Centre clicks only you can do (all read-only, from the research files):
  - **Black Myth: Wukong rating.** A Google snippet shows "3.0" that may belong to our listing.
    Check Products > My Products.
  - **The 2026-12-05 category deboost.** Is the notice cleared? Record views per day for the four
    reverted listings plus the untouched one (organic-ranking R9).
  - **Preferred Seller criteria and the current gap** (R6).
  - **Keyword volume** for the candidate titles (Shopee Ads keyword tool, Business Insights > Search
    Terms; the menu paths are `UNSOURCED`). Shopee autocomplete now returns error 90309999 to agents.
  - **12.12 / year-end campaign windows** (Marketing Centre > Campaign tab). The nomination window
    may already be closed.
  - **Affiliate (AMS) eligibility for Virtual Goods listings** (Marketing Centre > Affiliate
    Marketing Solution). The whole off-Shopee affiliate route depends on it.
  - **Bahasa Malaysia title rule (CPETTR).** Look for any enforcement date in Seller Centre
    announcements.
  - **Day-0 check of each pilot listing** before the listing-copy experiments in
    `docs/listing-copy-proposals-2026-12.md` section 6.
- Each of these is one logged experiment a day in `docs/experiments.md`, with no duplicate listings.
  Category edits are never allowed.
