/**
 * Post-delivery follow-up — the second, later message to a buyer whose order
 * was already delivered by the automated pipeline. It asks them to press
 * "Order Received" in Shopee and to leave a rating.
 *
 * This is the read end of the delivery pipeline, three days behind it:
 *   [webhook -> fulfillOrder -> deliverOnce]  ... 72h ...  [cron -> HERE]
 * Only buyers with no Shopee review on the order are messaged (2026-12-05).
 *
 * ── WHY THIS IS A SEPARATE, DELAYED PASS ─────────────────────────────────
 * Asking for five stars in the same breath as the credentials asks a buyer to
 * rate a login they have not tried yet. A day later they either are playing —
 * and the ask is fair — or they are not, and the message's "any issue,
 * message us here first" line pulls the complaint into chat instead of into a
 * one-star review. That routing is the commercial point of the message; do
 * not edit that line out.
 *
 * ── WHAT THIS MODULE MUST NEVER DO ───────────────────────────────────────
 * 1. NEVER offer anything in exchange for a rating. A discount, a voucher, a
 *    refund or a free game attached to a star request is an incentivised
 *    review under Shopee's policy and puts the listing at risk. Tested.
 * 2. NEVER restate a credential. The delivery message a day earlier is in the
 *    same chat thread and already carries the username and password; every
 *    extra copy is another permanent record of a SHARED account's password in
 *    a third-party log we cannot redact. buildFollowUpMessage() therefore
 *    takes an order id and nothing else, and the tests enforce that.
 * 3. NEVER message a buyer whose order a human created by hand. Rows with
 *    source <> AUTOMATED_ORDER_SOURCE belong to the admin who made them, same
 *    rule deliverOnce() follows in the webhook.
 *
 * ── SCHEMA DEPENDENCY ────────────────────────────────────────────────────
 * Everything here needs 0009_orders_follow_up.sql. Nothing here runs unless
 * SHOPEE_FOLLOW_UP is exactly "true", so deploying this code before that
 * migration is applied is inert rather than damaging — and the run summary
 * names the migration if the columns are missing, instead of failing with a
 * bare PostgREST error.
 *
 * Deliberately NOT wired into the webhook. The delivery path is the money
 * path: it turns a paid order into a redeemable row, and it currently works.
 * A follow-up is a nice-to-have that must not be able to break it, so it
 * shares no code with it and runs in its own request, a day later.
 */

import type { createAdminClient } from "@/utils/supabase/admin";
import { deliveryByOrderId } from "./order-delivery.ts";

type AdminClient = ReturnType<typeof createAdminClient>;

/**
 * Every cross-module import in this file is deferred to call time, exactly as
 * lib/fulfillment.ts does and for the same reason: this repo's tests run on
 * bare `node --test`, which does not resolve the `@/` tsconfig path alias. A
 * static import would make the whole module unloadable by the test runner,
 * and the pure half — the buyer-visible message — is the half that most needs
 * testing. tsc still type-checks all of it.
 */
async function getAdminClient(): Promise<AdminClient> {
  const mod = await import("@/utils/supabase/admin");
  return mod.createAdminClient();
}

/**
 * How long after delivery the follow-up goes out. Three days, not one
 * (Chaison, 2026-12-05): the receipt already asks for stars at delivery, so
 * this message is a check-in once the buyer has actually played.
 */
export const FOLLOW_UP_DELAY_HOURS = 72;

/**
 * How old an order may be before it is abandoned unfollowed.
 *
 * Shopee only lets a shop message a buyer within **30 days** of their order
 * (or 7 days of the buyer messaging first) — a manual resend outside that
 * fails `user_is_forbidden`, which is policy, not a bug. 25 days keeps a
 * margin for the gap between order and delivery, and stops a permanently
 * unsendable row from being retried every night forever.
 */
export const FOLLOW_UP_MAX_AGE_DAYS = 25;

/**
 * Give up after this many attempts on one order. The counter is incremented
 * on claim and on a failure just before it (recordPreClaimFailure), so a row that fails for a structural reason (deleted buyer, chat
 * permission revoked) drops out of the query after three nights instead of
 * costing two Shopee API calls a night until it ages out.
 */
export const MAX_FOLLOW_UP_ATTEMPTS = 3;

/** Orders examined per run. The cron fires daily; volume is a handful a day. */
const DEFAULT_BATCH_LIMIT = 25;
/**
 * How many un-followed-up orders to read before filtering on delivery. Larger
 * than the batch: undelivered orders in the window are read and then dropped.
 */
const CANDIDATE_SCAN_LIMIT = 200;

/**
 * The route's maxDuration (app/api/cron/follow-up/route.ts).
 */
export const FOLLOW_UP_MAX_DURATION_MS = 60_000;

/**
 * Worst case from a claim to a settled send, which is the only stretch where
 * a kill by Vercel leaves a row that looks sent forever.
 *
 * Since review 2026-12-08 the order-detail read (15 s timeout, plus a possible
 * token refresh) happens BEFORE the claim, so only the send sits inside this
 * window: sendBuyerMessage makes up to 3 attempts, each under a 10 s timeout
 * (a timeout itself is never retried), with backoff capped at 3 s + jitter
 * between them, plus a token read and two small DB writes. 40 s covers
 * 3 x 10 s + 2 x ~3.5 s with room for the writes.
 */
export const FOLLOW_UP_SEND_WORST_CASE_MS = 40_000;

/**
 * Wall-clock budget for CLAIMING: no new row is claimed once this much of the
 * run has passed, so even a worst-case send finishes before the function is
 * killed. Rows left over wait for the next run. (It was 40 s, which assumed a
 * 10 s ceiling on every call; the detail read is 15 s and the send can retry.)
 */
export const FOLLOW_UP_RUN_BUDGET_MS = FOLLOW_UP_MAX_DURATION_MS - FOLLOW_UP_SEND_WORST_CASE_MS;

export function withinRunBudget(startedAtMs: number, nowMs: number): boolean {
  return nowMs - startedAtMs <= FOLLOW_UP_RUN_BUDGET_MS;
}

/**
 * Written to follow_up_error at claim time and cleared once the send is
 * settled. A row that still carries it was claimed by a run that died before
 * it could send — visible, instead of indistinguishable from a success.
 */
export const FOLLOW_UP_CLAIM_MARKER =
  "claimed; send pending (if this stays, the run was killed before sending)";

/**
 * Whether an order's CURRENT Shopee status allows the follow-up.
 *
 * The message asks the buyer to tap "Order Received" and rate. That is only
 * sensible once the order is shipped and not in dispute:
 *   - send  — SHIPPED, TO_CONFIRM_RECEIVE, COMPLETED.
 *   - never — IN_CANCEL, TO_RETURN, CANCELLED. Asking for a rating during a
 *             cancel/return is the surest way to a 1-star review and reads
 *             badly in a Shopee dispute. Latched as done without sending.
 *   - later — anything else (not shipped yet, or a status we do not know).
 *             Left for a later run; each such run counts one attempt
 *             (recordPreClaimFailure), so the attempt cap retires it.
 * Finding 2026-12-08: the status was fetched and never checked.
 */
export type FollowUpStatusDecision = "send" | "never" | "later";

export function followUpStatusDecision(orderStatus: string): FollowUpStatusDecision {
  const status = orderStatus.trim().toUpperCase();
  if (status === "SHIPPED" || status === "TO_CONFIRM_RECEIVE" || status === "COMPLETED") {
    return "send";
  }
  if (status === "IN_CANCEL" || status === "TO_RETURN" || status === "CANCELLED") {
    return "never";
  }
  return "later";
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const SITE_URL = "https://www.gameshare.space";
const STEP_7_URL = `${SITE_URL}/tutorial#step-7`;

export interface FollowUpWindow {
  /** Follow up only on orders delivered at or before this instant (ISO). */
  readyBefore: string;
  /** …and at or after this one, so nothing near the contact limit is tried. */
  notOlderThan: string;
}

/** The two delivered_at bounds a row must sit between to be followed up. */
export function followUpWindow(now: Date): FollowUpWindow {
  return {
    readyBefore: new Date(now.getTime() - FOLLOW_UP_DELAY_HOURS * HOUR_MS).toISOString(),
    notOlderThan: new Date(now.getTime() - FOLLOW_UP_MAX_AGE_DAYS * DAY_MS).toISOString(),
  };
}

export interface FollowUpMessageInput {
  orderSn: string;
}

/**
 * Render the follow-up message.
 *
 * ── REWORDED 2026-12-05 (Chaison approved a check-in-first follow-up) ───
 * The 2026-09-05 template asked for ⭐⭐⭐⭐⭐ a day after delivery. Since
 * eb41a2c the receipt nudge asks for the stars at delivery, so repeating that
 * read as spam and the follow-up was switched off. This version opens with
 * "is it working?", routes any problem to chat BEFORE the ask, and asks for
 * "a rating" without a star count. It only goes to buyers who have not rated
 * (see lib/shopee-reviews.ts). Kept from the old template: the [GameShare]
 * header, the Order ID line, the quoted button names (literal Shopee UI
 * labels in each language), the BM line, and the step-7 help link.
 */
export function buildFollowUpMessage({ orderSn }: FollowUpMessageInput): string {
  // A message reading "Order ID:" with nothing after it is worse than no
  // message at all — the buyer cannot tell which of their orders it is about.
  if (typeof orderSn !== "string" || orderSn.trim() === "") {
    throw new Error("buildFollowUpMessage requires a non-empty order id");
  }

  return [
    `[GameShare]`,
    `Order ID: ${orderSn.trim()}`,
    ``,
    `👋 Just checking in — is the game running OK?`,
    ``,
    `⚠️ Any issue — message us here first, we'll sort it out.`,
    `   ${STEP_7_URL}`,
    ``,
    `If it's all good, please tap "Order Received" in Shopee and leave us`,
    `a rating. It really helps a small shop like ours 🙏`,
    ``,
    `Kalau semua OK, tolong tekan "Pesanan Diterima" dan beri rating untuk kami 🙏`,
  ].join("\n");
}

export interface FollowUpRunSummary {
  /** Rows the query returned as eligible. */
  scanned: number;
  /** Follow-ups Shopee accepted. */
  sent: number;
  /** Claimed, then proven or ambiguously failed. */
  failed: number;
  /** Claimed, then released without sending (lost claim, claim error, …). */
  skipped: number;
  /** Not asked because the buyer already left a Shopee review on the order. */
  alreadyReviewed: number;
  /** One line per order, safe to log and to return from the cron route. */
  details: string[];
}

interface PendingRow {
  id: string;
  shopee_order_id: string;
  delivered_at: string | null;
  follow_up_attempts: number | null;
  /** Shopee item ids on the order, for the already-reviewed check. */
  itemIds: number[];
}

/**
 * Send every follow-up that is due, at most once each, ever.
 *
 * The exactly-once protocol is the same CLAIM -> SEND -> KEEP-OR-RELEASE
 * used by deliverOnce() in app/api/webhooks/shopee/route.ts, and for the same
 * reason: two runs can overlap (a manual trigger during the nightly cron), so
 * the guarantee has to be enforced by the database, not by an in-process
 * check.
 *
 *   0. READ the order detail from Shopee (buyer id, status) — before the
 *      claim, so the claim-to-send window holds only the send (review
 *      2026-12-08) and no claim is made after FOLLOW_UP_RUN_BUDGET_MS.
 *   1. CLAIM with a conditional update (`where id = $1 and
 *      follow_up_sent_at is null`). Postgres serialises the two updates, so
 *      exactly one of two concurrent runners matches a row.
 *   2. SEND.
 *   3. KEEP the latch on success AND on an ambiguous failure — a possibly
 *      duplicate "please rate us" is a worse outcome than a missing one.
 *   4. RELEASE it only on a proven failure, so tomorrow's run retries it.
 *
 * Never throws: one bad row must not abort the batch, and nothing here is
 * load-bearing for a buyer who has already been delivered.
 *
 * NOT UNIT-TESTED, deliberately — every path talks to Supabase and to Shopee
 * and this repo has no test double for either (same boundary as fulfillOrder;
 * see lib/fulfillment.test.ts). The pure parts it delegates to —
 * buildFollowUpMessage() and followUpWindow() — carry the tests.
 */
export async function sendPendingFollowUps(options?: {
  now?: Date;
  limit?: number;
}): Promise<FollowUpRunSummary> {
  const now = options?.now ?? new Date();
  const limit = options?.limit ?? DEFAULT_BATCH_LIMIT;
  const summary: FollowUpRunSummary = { scanned: 0, sent: 0, failed: 0, skipped: 0, alreadyReviewed: 0, details: [] };
  // Measured from the very start, so slow review lookups count against it too.
  const startedAtMs = Date.now();

  const supabase = await getAdminClient();
  const { AUTOMATED_ORDER_SOURCE } = await import("./fulfillment");
  const { readyBefore, notOlderThan } = followUpWindow(now);

  // The `is("follow_up_sent_at", null)` predicate is repeated verbatim from
  // 0009's partial index (`where follow_up_sent_at is null`) on purpose —
  // that is what lets the planner use it. Extra filters on top are fine.
  //
  // Delivery is read from order_games, NOT orders.delivered_at — 0014 moved
  // the latch there and orders.delivered_at has been null ever since, which
  // silently stopped every follow-up (see lib/order-delivery.ts). Orders are
  // pre-filtered on created_at (delivery is never earlier than creation, so
  // this can only over-select), then filtered on the derived delivery time.
  const { data, error } = await supabase
    .from("orders")
    .select("id, shopee_order_id, follow_up_attempts")
    .is("follow_up_sent_at", null)
    .eq("source", AUTOMATED_ORDER_SOURCE)
    .lte("created_at", readyBefore)
    .gte("created_at", new Date(new Date(notOlderThan).getTime() - DAY_MS).toISOString())
    .lt("follow_up_attempts", MAX_FOLLOW_UP_ATTEMPTS)
    .order("created_at", { ascending: true })
    .limit(CANDIDATE_SCAN_LIMIT);

  if (error) {
    // 42703 is Postgres "undefined column". The only way to see it here is a
    // deploy that landed ahead of its migration, so say so rather than
    // surfacing a bare PostgREST string.
    const missingColumn = error.code === "42703" || /column .* does not exist/i.test(error.message);
    const detail = missingColumn
      ? `orders is missing the follow-up columns — apply ` +
        `supabase/migrations/0009_orders_follow_up.sql before enabling SHOPEE_FOLLOW_UP. ` +
        `(${error.message})`
      : `Failed to read pending follow-ups: ${error.message}`;
    console.error(`[follow-up] ${detail}`);
    summary.details.push(detail);
    return summary;
  }

  const orders = (data ?? []) as Array<Omit<PendingRow, "delivered_at" | "itemIds">>;
  let rows: PendingRow[] = [];
  if (orders.length > 0) {
    const { data: lines, error: linesError } = await supabase
      .from("order_games")
      .select("order_id, delivered_at, delivery_error, shopee_item_id")
      .in(
        "order_id",
        orders.map((o) => o.id),
      );
    if (linesError) {
      const detail = `Failed to read game lines for pending follow-ups: ${linesError.message}`;
      console.error(`[follow-up] ${detail}`);
      summary.details.push(detail);
      return summary;
    }
    const typedLines = (lines ?? []) as Array<{
      order_id: string;
      delivered_at: string | null;
      delivery_error: string | null;
      shopee_item_id: number | string | null;
    }>;
    const delivery = deliveryByOrderId(typedLines);
    const itemsByOrder = new Map<string, number[]>();
    for (const l of typedLines) {
      const id = Number(l.shopee_item_id);
      if (!Number.isFinite(id) || id <= 0) continue;
      itemsByOrder.set(l.order_id, [...(itemsByOrder.get(l.order_id) ?? []), id]);
    }
    rows = orders
      .map((o) => ({
        ...o,
        delivered_at: delivery.get(o.id)?.deliveredAt ?? null,
        itemIds: itemsByOrder.get(o.id) ?? [],
      }))
      .filter((r) => {
        if (r.delivered_at === null) return false;
        const t = new Date(r.delivered_at).getTime();
        return t <= new Date(readyBefore).getTime() && t >= new Date(notOlderThan).getTime();
      })
      .sort((a, b) => new Date(String(a.delivered_at)).getTime() - new Date(String(b.delivered_at)).getTime())
      .slice(0, limit);
  }
  summary.scanned = rows.length;

  // Never ask a buyer who has already rated (Chaison, 2026-12-05). Reviewed
  // orders are latched as done so they drop out of tomorrow's query; orders
  // whose review lookup failed are left untouched for a later run.
  if (rows.length > 0) {
    const { fetchReviewedOrderSns, ordersToAsk } = await import("./shopee-reviews.ts");
    const { reviewed, failedItems } = await fetchReviewedOrderSns(rows.flatMap((r) => r.itemIds));
    const split = ordersToAsk(rows, reviewed, failedItems);
    for (const r of split.alreadyReviewed) await markAlreadyReviewed(supabase, r, now, summary);
    for (const r of split.unchecked) {
      summary.skipped += 1;
      summary.details.push(`${r.shopee_order_id}: could not check for an existing review; held for a later run.`);
    }
    rows = split.ask;
  }

  for (const row of rows) {
    if (!withinRunBudget(startedAtMs, Date.now())) {
      summary.skipped += 1;
      summary.details.push(`${row.shopee_order_id}: run time budget used up; left for the next run.`);
      continue;
    }
    try {
      await followUpOnce(supabase, row, now, summary, startedAtMs);
    } catch (err) {
      // Defensive: followUpOnce is written not to throw, but a single
      // unexpected row must not cost the rest of the batch.
      const detail = `${row.shopee_order_id}: unexpected error — ${
        err instanceof Error ? err.message : String(err)
      }`;
      console.error(`[follow-up] ${detail}`);
      summary.failed += 1;
      summary.details.push(detail);
    }
  }

  return summary;
}

async function followUpOnce(
  supabase: AdminClient,
  row: PendingRow,
  now: Date,
  summary: FollowUpRunSummary,
  startedAtMs: number,
): Promise<void> {
  const orderSn = row.shopee_order_id;

  // ── 1. Who is this addressed to, and is it still worth asking? ─────────
  // Read BEFORE claiming (review 2026-12-08): this call has a 15 s timeout
  // plus a possible token refresh, and while it sat between the claim and
  // the send a slow answer could push the send past maxDuration, leaving a
  // row that looked sent forever. Nothing is claimed yet, so a failure here
  // needs no release. It still COUNTS as an attempt (recordPreClaimFailure),
  // so a row that can never get past this point is retired by the attempt
  // cap after MAX_FOLLOW_UP_ATTEMPTS runs instead of being re-read nightly
  // until it ages out (review 2026-12-08).
  //
  // Re-read from Shopee rather than from our own row: `orders` has never
  // stored a buyer user id (0008 made shopee_buyer_id nullable precisely
  // because the automated path has none), and adding that write to the
  // fulfilment insert would have put a new schema dependency in the money
  // path. One extra call on a daily batch of a handful of orders is the
  // cheaper trade by a wide margin.
  let buyerUserId: number | null = null;
  let orderStatus = "";
  try {
    const { getOrderDetail } = await import("./shopee-api");
    const detail = await getOrderDetail(orderSn);
    buyerUserId = detail.buyerUserId;
    orderStatus = detail.orderStatus;
  } catch (err) {
    const detail = `${orderSn}: could not read the order detail to find the buyer (${
      err instanceof Error ? err.message : String(err)
    }); left for a later run.`;
    console.error(`[follow-up] ${detail}`);
    await recordPreClaimFailure(supabase, row, detail);
    summary.failed += 1;
    summary.details.push(detail);
    return;
  }

  // ── 1b. Is the order in a state where asking makes sense? ──────────────
  const decision = followUpStatusDecision(orderStatus);
  if (decision === "never") {
    const note = `order is ${orderStatus} (cancel/return); not asked`;
    console.info(`[follow-up] ${orderSn}: ${note}`);
    // Latch it as done so it never comes back. Conditional on the latch still
    // being open, like the claim below, so a concurrent run is not disturbed.
    const { error: latchError } = await supabase
      .from("orders")
      .update({ follow_up_sent_at: now.toISOString(), follow_up_error: note })
      .eq("id", row.id)
      .is("follow_up_sent_at", null);
    if (latchError) {
      console.error(`[follow-up] ${orderSn}: could not latch as not-asked (${latchError.message})`);
    }
    summary.skipped += 1;
    summary.details.push(`${orderSn}: ${note}`);
    return;
  }
  if (decision === "later") {
    const detail = `${orderSn}: order is ${orderStatus || "(no status)"}, not shipped/completed yet; left for a later run.`;
    console.info(`[follow-up] ${detail}`);
    await recordPreClaimFailure(supabase, row, detail);
    summary.skipped += 1;
    summary.details.push(detail);
    return;
  }

  if (buyerUserId === null) {
    const detail = `${orderSn}: Shopee returned no buyer_user_id, so the follow-up cannot be addressed. Nothing was sent.`;
    console.error(`[follow-up] ${detail}`);
    await recordPreClaimFailure(supabase, row, detail);
    summary.failed += 1;
    summary.details.push(detail);
    return;
  }

  // The detail read may have taken a while: re-check the budget right before
  // claiming, so a worst-case send still finishes inside maxDuration.
  if (!withinRunBudget(startedAtMs, Date.now())) {
    summary.skipped += 1;
    summary.details.push(`${orderSn}: run time budget used up; left for the next run.`);
    return;
  }

  // ── 2. Claim ────────────────────────────────────────────────────────────
  const { data: claimed, error: claimError } = await supabase
    .from("orders")
    .update({
      follow_up_sent_at: now.toISOString(),
      follow_up_attempts: (row.follow_up_attempts ?? 0) + 1,
      follow_up_error: FOLLOW_UP_CLAIM_MARKER,
    })
    .eq("id", row.id)
    .is("follow_up_sent_at", null)
    .select("id");

  if (claimError) {
    const detail = `${orderSn}: could not claim the follow-up slot (${claimError.message}); not sending.`;
    console.error(`[follow-up] ${detail}`);
    summary.skipped += 1;
    summary.details.push(detail);
    return;
  }
  if (!claimed || claimed.length === 0) {
    const detail = `${orderSn}: follow-up slot already claimed by a concurrent run; not sending.`;
    console.info(`[follow-up] ${detail}`);
    summary.skipped += 1;
    summary.details.push(detail);
    return;
  }

  // ── 3. Send ─────────────────────────────────────────────────────────────
  const { sendBuyerMessage } = await import("./shopee-chat");
  const result = await sendBuyerMessage({
    orderSn,
    text: buildFollowUpMessage({ orderSn }),
    buyerUserId,
  });

  // ── 4. Keep or release ──────────────────────────────────────────────────
  if (result.sent) {
    console.info(`[follow-up] ${orderSn} sent: ${result.detail}`);
    // Clear the claim marker: the send is settled.
    await recordError(supabase, row.id, null);
    summary.sent += 1;
    summary.details.push(`${orderSn}: sent`);
    return;
  }

  if (result.ambiguous) {
    // Latch KEPT. A duplicate "please rate us" is worse than a missing one.
    const detail = `${orderSn}: AMBIGUOUS — latch kept, no retry. ${result.detail}`;
    console.error(`[follow-up] ${detail}`);
    await recordError(supabase, row.id, detail);
    summary.failed += 1;
    summary.details.push(detail);
    return;
  }

  const detail = `${orderSn}: proven not sent — released for a later run. ${result.detail}`;
  console.error(`[follow-up] ${detail}`);
  await releaseLatch(supabase, row.id, detail, summary, "failed");
}

/**
 * The buyer already reviewed: latch the row as done without sending, so it is
 * never picked up again. Conditional on the latch still being open, like the
 * claim in followUpOnce, so a concurrent run cannot double-handle it.
 */
async function markAlreadyReviewed(
  supabase: AdminClient,
  row: PendingRow,
  now: Date,
  summary: FollowUpRunSummary,
): Promise<void> {
  const note = "buyer already reviewed; not asked";
  const { error } = await supabase
    .from("orders")
    .update({ follow_up_sent_at: now.toISOString(), follow_up_error: note })
    .eq("id", row.id)
    .is("follow_up_sent_at", null);
  if (error) {
    console.error(`[follow-up] ${row.shopee_order_id}: could not mark as already reviewed (${error.message})`);
  }
  summary.alreadyReviewed += 1;
  summary.details.push(`${row.shopee_order_id}: ${note}`);
}

/** Put the row back on tomorrow's list, recording why it is there. */
async function releaseLatch(
  supabase: AdminClient,
  orderRowId: string,
  detail: string,
  summary: FollowUpRunSummary,
  bucket: "failed" | "skipped",
): Promise<void> {
  const { error } = await supabase
    .from("orders")
    .update({ follow_up_sent_at: null, follow_up_error: detail })
    .eq("id", orderRowId);

  if (error) {
    console.error(
      `[follow-up] could not release the follow-up latch on order row ${orderRowId}: ` +
        `${error.message}. It will look followed-up but is not; clear ` +
        `orders.follow_up_sent_at by hand if it matters.`,
    );
  }

  summary[bucket] += 1;
  summary.details.push(detail);
}

/**
 * A failure BEFORE the claim (order detail unreadable, status not yet
 * shippable, no buyer_user_id): record why AND count it as an attempt, so the
 * candidate query's `.lt("follow_up_attempts", MAX_FOLLOW_UP_ATTEMPTS)`
 * retires a row that keeps failing here, as it did when the claim (which
 * increments the counter) ran first.
 *
 * Conditional on the latch still being open (review 2026-12-08): a
 * concurrent run may have claimed the row since we read it, and an
 * unconditional write would replace its FOLLOW_UP_CLAIM_MARKER — the one
 * piece of evidence that a killed run left the row looking sent.
 * Exported for tests. Never throws.
 */
export async function recordPreClaimFailure(
  supabase: AdminClient,
  row: Pick<PendingRow, "id" | "follow_up_attempts">,
  detail: string,
): Promise<void> {
  const { error } = await supabase
    .from("orders")
    .update({
      follow_up_error: detail,
      follow_up_attempts: (row.follow_up_attempts ?? 0) + 1,
    })
    .eq("id", row.id)
    .is("follow_up_sent_at", null);

  if (error) {
    console.error(
      `[follow-up] could not record a pre-claim failure for order row ${row.id}: ${error.message}`,
    );
  }
}

/** Record why, without touching the latch. Only for a row THIS run has claimed. */
async function recordError(
  supabase: AdminClient,
  orderRowId: string,
  detail: string | null,
): Promise<void> {
  const { error } = await supabase
    .from("orders")
    .update({ follow_up_error: detail })
    .eq("id", orderRowId);

  if (error) {
    console.error(
      `[follow-up] could not write follow_up_error for order row ${orderRowId}: ${error.message}`,
    );
  }
}
