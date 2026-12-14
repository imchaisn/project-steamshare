# Deploy checklist: overnight branch 2026-12-08

**Branch:** `claude/credit-spend-automation-deadline-dced34`. **Base:** `master` at `206d5bc` (PR #5).
**Written:** 2026-12-08 01:30 +07:00 by the deploy-readiness critic, overnight, owner asleep.
**Updated:** 2026-12-08 01:50 +07:00 for round 3 (`89bde64`) and round 4; 02:20 +07:00 for round 4
being committed (`c6e3673`, docs `6af203f`) and the **uncommitted round-5 working tree** (admin
restyle + Log out button, review fixes, section 1.11).
**Status: NOTHING HERE IS DEPLOYED.** Nobody pushed, merged, migrated or wrote to anything live.

> **Merged with `master` on 2026-12-14 (read this first).** Master moved on to `ede997e`
> (`f5cc4ae`..`ede997e`: UnpackCard gift codes, a second Shopee shop, migration 0017, the
> `/api/cron/shopee-tokens` keep-alive, `SHOPEE_GIFTCARDS` / `UNPACKCARD_GIFT_SELLER_KEY` /
> `SHOPEE_PRIMARY_SHOP_ID`). Those are master's own changes, covered by master's docs, and are
> what production is meant to run before this branch lands. **The baseline for this branch is
> now `ede997e`, not `206d5bc`.** In particular the rollback target below is the **`ede997e`**
> production deployment. Rolling back to a `206d5bc` build would also strip gift cards and the
> second-shop fixes: paid gift-card orders would fall into `no_mapping`, cancelled ones would no
> longer be voided, and with two rows in `shopee_auth` the old `limit(1)` could hand the game
> shop's chat and ship calls the gift shop's token. Going back past `ede997e` therefore needs
> `SHOPEE_GIFTCARDS=false` and a check that `shopee_auth` holds a single row.
>
> The merge itself changed three things beyond resolving conflicts:
> - master's keep-alive sweep (`refreshQuietShopTokens`) now refreshes through this branch's
>   token-refresh lease (`getValidAccessTokenWith(..., { force: true })`), so it can no longer
>   spend the single-use refresh token at the same moment as a webhook or cron;
> - the admin gift-card **Resend** asks Shopee for the order's live status first and refuses
>   unless it is `paid`, so it cannot send codes while a cancel or return request is open
>   (`IN_CANCEL` / `TO_RETURN`, "disputed") or after `CANCELLED`;
> - the gift-card section sits in the new admin layout, with a "Gift cards" nav link.
> Section references to `206d5bc` further down describe the state when this doc was written.

Tags follow TEAM.md section 7: `FACT-V` means I ran or read it tonight. `FACT-S` means a repo file
says so. `ASSUMPTION` means I inferred it. `UNVERIFIED` means it has to be checked before anyone
relies on it.

What this doc covers: the nine commits in `git log 206d5bc..HEAD` (`eec5b59`, `5488bd3`,
`fe84853`, `3fe165d`, `f9c05dd`, round 3 = `89bde64`, docs = `2bda751`, round 4 = `c6e3673`,
docs = `6af203f`) and the **uncommitted round-5 working tree** (14 modified files plus the new
`app/admin/admin.module.css`, section 1.11). `fe84853` must never ship without `89bde64`, and the
fulfilment batch must not ship without round 5. Round 5 must be committed and re-reviewed before
anything merges.

---

## 0. Verdict, in short

| Ship order | What | Owner's eyes needed? |
|---|---|---|
| **1. Safe first** | `3fe165d` CI and test scripts, `f9c05dd` docs | No. Neither one changes runtime code. |
| **2. Safe, buyer-visible** | `eec5b59` buyer-site redesign | A 5-minute look on a phone after deploy |
| **3. Owner review, then ship together** | `5488bd3` + `fe84853` + `89bde64` (round 3) + `c6e3673` (round 4) + the round-5 working tree once committed (fulfilment, lookup, follow-up, chat sweep, token refresh, admin login, admin restyle + Log out) | **Yes.** These touch money, credentials and the Shopee token. |
| **Do NOT ship as-is** | `fe84853` without `89bde64` | Known-device marker had unlimited guessing, lasted 180 days and survived logout. A failed token refresh held the lease for 30 s and waiters never took over. |
| **Do NOT ship as-is** | `89bde64` without round 4 | Two same-millisecond token claimers could release each other's lease; an unsigned `null` webhook body returned 500; the lookup code phase could pair a pinned username with another account's password (section 1.10). |
| **Do NOT ship as-is** | `c6e3673` without round 5 | The zero-line repair could re-run on an old, already-shipped order and auto-send a second set of credentials; it could NACK forever when the mapping or stock changed; a lost orders-upsert race could ship an empty order; a double-click on a supplier refresh could spend two redemptions (section 1.11). |
| **Do NOT commit to the public repo without review** | `docs/listing-copy-proposals-2026-12.md`, `docs/shorts-traffic-pipeline.md` (untracked) | Yes. See section 5. |

Can the batches be split? `FACT-V` (`git merge-tree`, no checkout): `3fe165d` and `f9c05dd` each
cherry-pick cleanly onto `206d5bc`. `eec5b59` is the first commit on the branch, so it can ship
alone. The `89bde64` `app/page.tsx` fix (retry after a deferred refresh) needs `5488bd3`/`fe84853`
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
deployment (the `ede997e` build since the 2026-12-14 merge; see the note at the top) and choose
Instant Rollback / Promote. Alternatively, `git revert`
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
    `/api/lookup` stops serving it. **This covers only cancellations whose push arrives after the
    deploy.** Orders cancelled before it keep `verified=true` until someone un-verifies them by
    hand (post-deploy catch-up below, owner action 15).
  - `fulfillOrder()` writes a placeholder `order_games` line (`account_game_id` null) for every item
    it could not serve, and repairs half-written rows on retry. Placeholders, too, exist only for
    orders fulfilled after the deploy; known partial orders from before need them added by hand.
  - Round 5 (working tree): the zero-line repair runs only on a never-shipped order under 6 h old;
    a lost upsert race NACKs instead of shipping empty; see section 1.11.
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
  - **Before the deploy (owner action 14):** read-only query for automated `orders` rows with no
    `order_games` rows, so any existing zero-line orders are known. Round 5 leaves them alone.
  - **Post-deploy catch-up (owner action 15):** a read-only `get_order_detail` pass (for example an
    extension of `scripts/reconcile-shopee-orders.mjs`) that lists automated orders with
    `verified=true` that Shopee now shows as `CANCELLED`; set `verified=false` on each by hand. Add
    placeholder lines to known partial orders.
  - When a placeholder is filled by hand, set `account_game_id` **and** `delivered_at=now()` and
    clear `delivery_error` in the same edit, or the next push delivers that game again (the
    round-5 log texts say this).
- **Roll back:** Vercel rollback. **Data that stays after a rollback:**
  - `verified=false` on cancelled orders. That is the desired state.
  - Placeholder `order_games` lines with a null `account_game_id`. The schema allows null, and
    `lib/shopee.ts` is unchanged on this branch, so lookup reads these lines the same way. But
    `UNVERIFIED`: how `206d5bc`'s `fulfillOrder()` treats a placeholder line when a push is retried.
  - **Mapping edits on partial orders fail after a rollback.** `FACT-V`: `206d5bc`'s
    `PATCH /api/admin/orders` counts every `order_games` line, placeholders included, and returns
    409 for more than one. This branch counts only lines that hold a game. After a rollback, set
    the mapping directly on the `order_games` row instead of in the panel.
  - After a rollback, disputed orders get delivered again (the old behaviour).

### 1.3 `5488bd3` + `fe84853` Lookup hardening

- **What:**
  - The request body is strictly typed (`lib/lookup-input.ts`). Every field must be a string, or the
    request gets a 400 recorded as a failure.
  - The attempt row is reserved **before** the rate-limit check, so parallel bursts count each other.
  - A forced refresh on a **supplier** order is claimed atomically (`lib/refresh-claim.ts`). Inside
    `REFRESH_COOLDOWN_MS` it is refused with HTTP 429 `refreshDeferred` and a wait time. TOTP refreshes
    are never gated.
- **Cooldown:** **15 s**, `FACT-V`, `REFRESH_COOLDOWN_MS = 15_000` in `lib/lookup-input.ts`.
  CHECKPOINT now says 15 s too (it said 60 s before the 01:50 update).
- **Round 4 (`c6e3673`):** the code phase leaves `password` out when the caller pins a username
  different from the stored account's. Covered in `lib/routes/lookup.test.ts`.
- **Round 5 (working tree):**
  - The supplier refresh claim row gets a primary key derived from (bucket, 15 s slot), so two
    claims in one slot collide (23505) and only one is honoured even if commits land out of order.
    **Remaining race:** two claims straddling a slot boundary that commit out of order can both be
    honoured. Closing it needs a migration (owner action 16).
  - The per-IP bucket scores in-flight (`pending`) rows at the failure weight
    (`pendingWeightFor()`), so a parallel burst of unknown ids gets no more than the sequential
    failure budget. The per-order bucket keeps pending rows light.
  - `app/page.tsx`: a deferred refresh keeps the code on screen and counts down (buttons disabled
    until the server's wait ends, capped at 120 s); every failed newest-code request retries as a
    newest-code request; copy falls back to `execCommand("copy")` and then to a selectable code.
- **Risk: low to medium.**
  - A buyer pressing "new code" twice quickly on a supplier order now sees a wait message instead of
    a code. `89bde64`'s `app/page.tsx` makes the "Try again" button re-request a forced refresh,
    so the buyer is not served the cached code that Steam rejected.
  - A legitimate client that sends a non-string field now gets a 400. Only our own page calls this
    route (`ASSUMPTION`).
- **Verify:** V0-V2. Then send one malformed request, `POST /api/lookup {"orderId":["x"]}`, which
  should return 400. Do it once only, because each failure costs triple weight against your IP
  bucket. **Do not** test the refresh cooldown on a supplier test order, since it spends redemptions.
- **Roll back:** Vercel rollback. Reserved rows in `lookup_attempts` age out of the 15-minute window
  by themselves.

### 1.4 `5488bd3` + `fe84853` + `89bde64`: post-delivery follow-up

- **What:**
  - The check-in is skipped for orders in cancel or return (`followUpStatusDecision()`).
  - The order detail is read **before** the claim.
  - No new row is claimed after `FOLLOW_UP_RUN_BUDGET_MS` (60 s − 40 s = 20 s into the run).
  - `89bde64`: a failure before the claim now counts an attempt (`recordPreClaimFailure`, only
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
  reads, and reads are paged. Round 4 (working tree): a non-2xx `send_message` answer is never
  counted as sent; a 5xx is logged as "delivery unknown, not retried".
- **Risk: low to medium.** This code sends messages to buyers.
- **Verify:** the next GitHub Actions `chat-sweep` run (it really fires every ~5-26 h, owner action 6).
  Read the summary in the Actions log. The number of replies should not exceed the number of buyers
  who wrote in.
- **Roll back:** Vercel rollback.

### 1.6 Token refresh: `5488bd3` + `fe84853` + `89bde64` + round-4 working tree

- **What:** the single-use Shopee refresh token is protected by a claim lease on
  `shopee_auth.updated_at`. Round 3 (`89bde64`):
  - the claim writes a timestamp the caller chose (`claimAt`);
  - a failed claim or refresh **releases** the lease;
  - a waiter re-reads on every poll and **takes over once** after the lease lapses;
  - `REFRESH_TIMEOUT_MS` goes from 10 s to **25 s**, `CLAIM_LEASE_MS` from 30 s to **45 s**, and the
    waiter budget from 15 s to **30 s**.

  Round 4 (working tree):
  - the claim time carries three random microsecond digits (`uniqueClaimAt`), so two callers that
    claim in the same millisecond cannot release each other's lease;
  - the release returns whether a row matched and logs "lease released" or "nothing to release";
  - the "Shopee completed this one, re-authorise" hint prints only for a failure after a refresh
    was sent, not for a failed claim. New tests in `lib/shopee-token-refresh.test.ts`.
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
  - The shared caps depend on the caller's tier (`89bde64`): `untrusted` 100 in `login:*`,
    `device` 20 in `login:kd`, `api` (valid `x-api-secret`) none. The per-IP cap applies to all.
  - Session expiry (30 days, 5 minutes of future skew) is now enforced on the server.
  - New `POST /api/auth/logout`, which clears the session and (`89bde64`) the marker.
  - `89bde64`: the known-device marker lasts **30 days, sliding**. `proxy.ts` re-issues it on every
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
  - With `89bde64`, simply **opening `/admin` once after the deploy** issues the marker.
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
  4. **Log out button** (round 5, working tree; `FACT-V`: `app/admin/page.tsx` is the only caller
     of `/api/auth/logout`). Press **Log out** in the `/admin` header. It should land on
     `/admin/login`, both cookies should be gone, Back should not return to `/admin` content, and
     opening `/admin` should redirect to login. If round 5 is not deployed, use the devtools
     console instead: `fetch('/api/auth/logout',{method:'POST'})`.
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
  - The workflow pins Node 24. The unit tests need Node 22.9 or later; the `lib/routes/` tests
    need **Node 22.15 or later** (`node:module` `registerHooks`). `FACT-V`: they ran on v26.3.0.
- **Roll back:** revert the commit.

### 1.9 `f9c05dd` Docs

- **What:** published order ids and usernames are replaced by placeholders, doc drift is fixed, and
  the OWNER ACTIONS list is added. It changes no code.
- **Risk:** none at runtime. **Git history still holds every redacted value** (owner action 1).
  Pushing this commit hides nothing that is already public.
- **Roll back:** not needed.

### 1.10 Round 4 (`c6e3673`): route tests + four fixes

- **What:**
  - **Route integration tests**, new folder `lib/routes/` (113 tests), added to the `npm test` glob
    in `package.json`:
    - `webhook-shopee.test.ts`: signature check, push log, disputed and cancelled branches,
      delivery and ship latches, the null-body / numeric-ordersn cases;
    - `lookup.test.ts`: input validation, attempt reservation, `refreshDeferred` 429, the pinned
      username case;
    - `auth.test.ts`: login tiers and caps, marker minting, logout, `proxy.ts` marker re-issue;
    - `crons.test.ts`: follow-up, chat-sweep and boost cron handlers.

    Each calls the real handler with fetch stubbed (any unexpected request throws) and the in-memory
    `lib/testing/fake-supabase.ts`, via a `node:module` resolve hook for the `@/` alias. No
    production seam was added. The webhook test subclasses the fake to apply column defaults
    (the shared fake does not), which later route tests may need too.
  - **Webhook** (`app/api/webhooks/shopee/route.ts`): the parsed body is used only if it is a plain
    object, and `ordersn` only if it is a string, so an unsigned `null` body no longer returns 500.
  - **Lookup** (`app/api/lookup/route.ts`): pinned-username code phase omits `password` (1.3).
  - **Chat sweep send** (`lib/chat-sweep.ts`): non-2xx is never "sent" (1.5).
  - **Token refresh** (`lib/shopee-token-refresh.ts`, `lib/shopee-auth.ts`): unique claim time,
    release result, stage-aware log (1.6).
  - **Comments only** (`lib/auth.ts`, `app/api/auth/login/route.ts`, `app/api/auth/logout/route.ts`):
    logout is not called by any page yet (1.7).
- **Risk: low**, and each fix narrows an existing round-3 path. The tests change nothing at runtime.
- **Verify:** as for 1.3, 1.5 and 1.6. Before merging: commit, then `npm test` and
  `npm run typecheck` again.
- **Roll back:** Vercel rollback. It writes no new kind of data.
- **Status:** committed as `c6e3673`.

### 1.11 Round 5: uncommitted working tree (admin restyle + Log out, review fixes)

- **What:**
  - **Admin panel and login restyle** (`app/admin/page.tsx`, `app/admin/login/page.tsx`, new
    `app/admin/admin.module.css`, scoped to `/admin`). Buyer-site look: pill header with an
    "Owner console" tag and Log out, framed panels with counts, labelled form grids, a sticky
    section-link bar, a summary line, a "Supplier code fetching on/off" chip. Wide tables scroll
    sideways with the first column pinned; inputs stay 16px. Every fetch, request body, field,
    inline edit, status control and reveal/hide flow is unchanged (agent report; `ASSUMPTION`
    until a browser check). Warnings are amber now (the old `text-warn` class did not exist).
    The login button locks while a login is in flight. This copy of `/admin` has no tabs, no
    orders tab and no rate-limit tools; the restyle covers only what exists here.
  - **Log out** (section 1.7): clears revealed passwords, POSTs same-origin to
    `/api/auth/logout`, then `window.location.replace("/admin/login")`; on failure it stays and
    says the session is still live.
  - **Fulfilment** (`lib/fulfillment.ts`): zero-line repair only when `shipped_at` is null and the
    row is under 6 h old (`ZERO_LINE_REPAIR_WINDOW_MS`); mirror account always line 1 when active;
    nothing allocatable falls back to master (ACK + ship + ACTION REQUIRED); a lost upsert race
    with no lines yet NACKs (`racedOrderResult()`).
  - **Webhook log texts** (`app/api/webhooks/shopee/route.ts`): hand fixes set `account_game_id`
    and `delivered_at=now()` and clear `delivery_error` together.
  - **Lookup** (section 1.3): refresh-claim slot PK, heavy pending rows per IP, page countdown and
    copy fallback.
  - **Tests:** 8 new; `lib/testing/fake-supabase.ts` treats `id` as a primary key.
- **Risk: low to medium.** The fulfilment changes narrow the round-2 repair back towards master's
  behaviour. The admin restyle is the largest diff (`app/admin/page.tsx`, about 1,500 lines
  changed) and has no automated test; a broken `/admin` hurts the owner, not buyers.
- **Verify:** after the deploy, open `/admin` on a phone and a desktop: every section loads, one
  inline edit saves, reveal/hide works, the supplier chip matches reality, then press Log out
  (1.7 item 4). Lookup checks as in 1.3, TOTP orders only.
- **Before merging:** commit; fix the stale "nothing calls logout" comments in `lib/auth.ts` and
  `app/api/auth/logout/route.ts`; run `npm test` and `npm run typecheck` again.
- **Roll back:** Vercel rollback. Claim rows with a derived id are ordinary `lookup_attempts` rows
  and age out. See 1.2 for the 409 on partial-order mapping edits after a rollback.

---

## 2. Pre-deploy gate

| Gate | State |
|---|---|
| `npm run typecheck` | **PASS**, `FACT-V` 2026-12-08 02:18 +07:00, on the working tree (nine commits + round 5) |
| `npm test` | **PASS, 535/535**, `FACT-V` 2026-12-08 02:18 +07:00, working tree. Was 527/527 at 01:47 (round 4) and 411/411 at 01:24. |
| `npx eslint app/admin` | **PASS** (no output), `FACT-V` 2026-12-08 02:18 +07:00 |
| `npx next typegen` + typecheck in CI | Not run tonight. Runs automatically once the branch is pushed. |
| `next build` | **NOT RUN.** Forbidden tonight. Let the Vercel preview build of the pushed branch prove it, or run it locally before merging. |
| Round-3 fixes committed | **YES**, `89bde64`. |
| Round-4 fixes committed | **YES**, `c6e3673`. |
| Round-5 changes committed | **NO.** 14 modified files and the untracked `app/admin/admin.module.css`. Commit, then run tests again. |
| Zero-line orders known | **Run the read-only query first** (owner action 14). |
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

11. **Commit the round-5 working tree** (section 1.11) before any merge. Round 4 is committed
    (`c6e3673`). Never ship `fe84853` without `89bde64`, or `c6e3673` without round 5.
12. **After the deploy, open `/admin` on every device you use** (known-device marker, section 1.7).
    Keep the API_SECRET escape hatch somewhere you can reach.
13. **Check the webhook function's maximum duration in Vercel** against the new worst-case token wait
    of 30 s + 25 s (section 1.6).
14. **Before the deploy: read-only query for automated orders with no `order_games` rows** (1.2).
15. **After the deploy: catch-up pass** for old cancels (`verified=true` but `CANCELLED` in Shopee,
    un-verify by hand) and add placeholder lines to known partial orders (1.2).
16. **Optional migration** to close the refresh-claim slot-boundary race (1.3).

The CHECKPOINT owner action "Decide on a Log out button" is **resolved** by round 5 (1.7, 1.11).

---

## 4. What is missing: unverified claims and untested paths

- **Route handlers now have integration tests** (round 4, `lib/routes/*.test.ts`, section 1.10):
  the webhook, lookup, login, logout, `proxy.ts` and the three cron routes. They are still the
  real handlers against a fake database and a stubbed network, not a live run. Routes **not**
  covered: the admin API routes (`app/api/admin/*`), the Shopee OAuth callback
  (`app/api/shopee/callback`) and `app/api/health`.
- **`app/page.tsx` retry, countdown and copy fallback** (`89bde64` + round 5) have no test. Check
  them by hand after the deploy, and only on a TOTP order. A supplier order spends redemptions.
- **The admin restyle and Log out button** (round 5) have no test and were not opened in a
  browser tonight (no real credentials on the local admin). Check by hand after the deploy
  (1.11).
- **Refresh-claim slot-boundary race** (1.3): known, not closed without a migration.
- **No `FACT-V` that anything on this branch serves a real buyer.** Every claim in CHECKPOINT's
  overnight section is `FACT-S` (code read and unit tests), not a live run.
- **CHECKPOINT drift: fixed** at 01:50. CHECKPOINT now has the 15 s cooldown, the three-tier caps,
  the sliding marker, `KNOWN_DEVICE_GENERATION`, the 45 s / 25 s / 30 s token timings, pre-claim
  failure counting and the round-4 working tree.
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
