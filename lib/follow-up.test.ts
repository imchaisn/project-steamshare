import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FOLLOW_UP_DELAY_HOURS,
  FOLLOW_UP_MAX_AGE_DAYS,
  buildFollowUpMessage,
  followUpWindow,
} from "./follow-up.ts";

// Same coverage boundary as lib/fulfillment.test.ts: the pure, buyer-visible
// half is tested here. sendPendingFollowUps() talks to Supabase and to Shopee
// on every path and this repo has no test double for either, so it is flagged
// in its own doc comment rather than faked.

const ORDER_SN = "250903ABCDEFGH";

// ── The message ──────────────────────────────────────────────────────────

test("includes the order id", () => {
  assert.ok(buildFollowUpMessage({ orderSn: ORDER_SN }).includes(ORDER_SN));
});

test("leads with the [GameShare] header and the order id on line 2", () => {
  const lines = buildFollowUpMessage({ orderSn: ORDER_SN }).split("\n");
  assert.equal(lines[0], "[GameShare]");
  assert.equal(lines[1], `Order ID: ${ORDER_SN}`);
});

test("asks for the receipt confirmation in both languages", () => {
  const message = buildFollowUpMessage({ orderSn: ORDER_SN });
  // The English label is the literal button in Shopee's UI; the Malay one is
  // the same button for a buyer with the app in BM. Both must be quoted
  // exactly or the buyer hunts for a control that is not named that.
  assert.match(message, /"Order Received"/);
  assert.match(message, /"Pesanan Diterima"/);
});

test("asks for a rating in both languages, without demanding five stars", () => {
  // Chaison, 2026-12-05: the receipt already asks for five stars. This later
  // message is a check-in, so its ask is a plain "a rating", not a star count.
  const message = buildFollowUpMessage({ orderSn: ORDER_SN });
  assert.match(message, /a rating/);
  assert.match(message, /beri rating/);
  assert.doesNotMatch(message, /5-star|⭐/);
});

test("opens with the check-in, before any rating ask", () => {
  const message = buildFollowUpMessage({ orderSn: ORDER_SN });
  const checkIn = message.search(/is the game running OK\?/);
  assert.ok(checkIn > 0, "the check-in question must be there");
  assert.ok(checkIn < message.indexOf("a rating"), "the check-in must come before the rating ask");
  assert.ok(message.indexOf("message us here first") < message.indexOf("a rating"),
    "the route-problems-to-chat line must come before the rating ask");
});

test("waits three days after delivery, so the buyer has actually played", () => {
  assert.equal(FOLLOW_UP_DELAY_HOURS, 72);
});

test("offers nothing in exchange for the rating", () => {
  // Shopee treats an incentivised review as a listing violation. This test is
  // the guard on that: no discount, refund, voucher or gift may ever appear
  // in the same message that asks for stars.
  const message = buildFollowUpMessage({ orderSn: ORDER_SN }).toLowerCase();
  for (const bait of ["discount", "voucher", "free game", "refund", "cashback", "gift"]) {
    assert.ok(!message.includes(bait), `follow-up must not offer "${bait}" for a rating`);
  }
});

test("routes problems to chat before they become a rating", () => {
  const message = buildFollowUpMessage({ orderSn: ORDER_SN });
  assert.match(message, /message us here first/i);
  assert.ok(message.includes("https://www.gameshare.space/tutorial#step-7"));
});

test("uses the www host everywhere, never the bare apex", () => {
  // The apex 308-redirects to www and this is opened in Shopee's in-app
  // webview, where the extra hop is a real failure mode.
  assert.doesNotMatch(buildFollowUpMessage({ orderSn: ORDER_SN }), /https:\/\/gameshare\.space/);
});

test("carries no credential of any kind", () => {
  // The follow-up is sent a day late into a chat thread that already holds
  // the credentials. It must never restate them: it takes no username and no
  // password, and it must not grow a label for one either.
  const message = buildFollowUpMessage({ orderSn: ORDER_SN });
  assert.doesNotMatch(message, /password/i);
  assert.doesNotMatch(message, /username/i);
  assert.doesNotMatch(message, /guard code/i);
});

test("refuses to build a message with no order id", () => {
  // "[GameShare] Order ID:" with nothing after it reaching a buyer is worse
  // than a follow-up that never sends, so this throws rather than degrades.
  assert.throws(() => buildFollowUpMessage({ orderSn: "   " }), /order id/i);
});

// ── The window ───────────────────────────────────────────────────────────

test("becomes eligible exactly FOLLOW_UP_DELAY_HOURS after delivery", () => {
  const now = new Date("2026-09-10T04:00:00.000Z");
  const { readyBefore } = followUpWindow(now);
  assert.equal(
    readyBefore,
    new Date(now.getTime() - FOLLOW_UP_DELAY_HOURS * 3_600_000).toISOString(),
  );
});

test("stops chasing orders that are near Shopee's 30-day contact limit", () => {
  const now = new Date("2026-09-10T04:00:00.000Z");
  const { notOlderThan } = followUpWindow(now);
  assert.equal(
    notOlderThan,
    new Date(now.getTime() - FOLLOW_UP_MAX_AGE_DAYS * 86_400_000).toISOString(),
  );
  // A shop may only message a buyer within 30 days of the order. Anything at
  // or past that fails user_is_forbidden, so the cutoff must stay under it
  // with room for the delivery-to-order lag.
  assert.ok(FOLLOW_UP_MAX_AGE_DAYS < 30);
});

test("leaves a usable window between eligible and too old", () => {
  const now = new Date("2026-09-10T04:00:00.000Z");
  const { readyBefore, notOlderThan } = followUpWindow(now);
  assert.ok(notOlderThan < readyBefore, "the window must not be inverted");
});

// ── Order status gate (finding 2026-12-08) ───────────────────────────────
// The follow-up asks for "Order Received" and a rating. It must never go to
// an order that is being cancelled, returned, or is already cancelled.

test("only shipped / awaiting-receipt / completed orders are asked", async () => {
  const { followUpStatusDecision } = await import("./follow-up.ts");
  assert.equal(followUpStatusDecision("SHIPPED"), "send");
  assert.equal(followUpStatusDecision("TO_CONFIRM_RECEIVE"), "send");
  assert.equal(followUpStatusDecision("COMPLETED"), "send");
});

test("a cancel, return or cancelled order is latched as done and never asked", async () => {
  const { followUpStatusDecision } = await import("./follow-up.ts");
  assert.equal(followUpStatusDecision("IN_CANCEL"), "never");
  assert.equal(followUpStatusDecision("TO_RETURN"), "never");
  assert.equal(followUpStatusDecision("CANCELLED"), "never");
  assert.equal(followUpStatusDecision(" to_return "), "never");
});

test("a not-yet-shipped or unknown status is held for a later run, not sent", async () => {
  const { followUpStatusDecision } = await import("./follow-up.ts");
  assert.equal(followUpStatusDecision("READY_TO_SHIP"), "later");
  assert.equal(followUpStatusDecision("PROCESSED"), "later");
  assert.equal(followUpStatusDecision("SOMETHING_NEW"), "later");
});

// ── Run budget (finding 2026-12-08) ──────────────────────────────────────
// The route has maxDuration = 60. A run killed between a claim and its send
// left a row that looked sent. Stop claiming well before the limit.

test("the run stops claiming new rows before the function's 60 s limit", async () => {
  const { FOLLOW_UP_RUN_BUDGET_MS, withinRunBudget } = await import("./follow-up.ts");
  assert.ok(FOLLOW_UP_RUN_BUDGET_MS <= 40_000);
  assert.equal(withinRunBudget(0, 1_000), true);
  assert.equal(withinRunBudget(0, FOLLOW_UP_RUN_BUDGET_MS + 1), false);
});

test("a claimed row carries a visible marker until the send is settled", async () => {
  const { FOLLOW_UP_CLAIM_MARKER } = await import("./follow-up.ts");
  assert.match(FOLLOW_UP_CLAIM_MARKER, /claimed/i);
  assert.match(FOLLOW_UP_CLAIM_MARKER, /pending/i);
});

test("the claim deadline leaves room for a worst-case send before maxDuration", async () => {
  const { FOLLOW_UP_RUN_BUDGET_MS, FOLLOW_UP_SEND_WORST_CASE_MS, FOLLOW_UP_MAX_DURATION_MS } =
    await import("./follow-up.ts");
  // send: 3 attempts x 10 s timeout + 2 backoffs of up to ~3.5 s
  assert.ok(FOLLOW_UP_SEND_WORST_CASE_MS >= 3 * 10_000 + 2 * 3_500);
  assert.ok(FOLLOW_UP_RUN_BUDGET_MS + FOLLOW_UP_SEND_WORST_CASE_MS <= FOLLOW_UP_MAX_DURATION_MS);
});

test("the order-detail read happens before the claim, not between claim and send", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./follow-up.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function followUpOnce("));
  const detailAt = fn.indexOf("getOrderDetail(orderSn)");
  const claimAt = fn.indexOf("follow_up_error: FOLLOW_UP_CLAIM_MARKER");
  const sendAt = fn.indexOf("sendBuyerMessage(");
  assert.ok(detailAt > 0 && claimAt > 0 && sendAt > 0);
  assert.ok(detailAt < claimAt, "detail read must precede the claim");
  assert.ok(claimAt < sendAt);
});

// ── Pre-claim failures still count toward the attempt cap (review 2026-12-08) ──

test("a row that fails before the claim three runs in a row is retired by the attempt cap", async () => {
  const { recordPreClaimFailure, MAX_FOLLOW_UP_ATTEMPTS } = await import("./follow-up.ts");
  const { FakeSupabase } = await import("./testing/fake-supabase.ts");
  const db = new FakeSupabase().seed("orders", [
    { shopee_order_id: ORDER_SN, follow_up_sent_at: null, follow_up_attempts: 0, follow_up_error: null },
  ]);
  for (let run = 0; run < MAX_FOLLOW_UP_ATTEMPTS; run++) {
    const row = db.rows("orders")[0] as { id: string; follow_up_attempts: number | null };
    await recordPreClaimFailure(db as never, row, `${ORDER_SN}: order is READY_TO_SHIP; left for a later run.`);
  }
  const after = db.rows("orders")[0];
  assert.equal(after.follow_up_attempts, MAX_FOLLOW_UP_ATTEMPTS);
  // The candidate query filters .lt("follow_up_attempts", MAX_FOLLOW_UP_ATTEMPTS).
  assert.ok(!((after.follow_up_attempts as number) < MAX_FOLLOW_UP_ATTEMPTS), "no longer a candidate");
  assert.equal(after.follow_up_sent_at, null, "the latch is never touched");
});

test("a pre-claim failure never overwrites a concurrent run's claim marker", async () => {
  const { recordPreClaimFailure, FOLLOW_UP_CLAIM_MARKER } = await import("./follow-up.ts");
  const { FakeSupabase } = await import("./testing/fake-supabase.ts");
  const db = new FakeSupabase().seed("orders", [
    {
      shopee_order_id: ORDER_SN,
      // Another run claimed it after this run read it.
      follow_up_sent_at: "2026-12-08T04:00:00.000Z",
      follow_up_attempts: 1,
      follow_up_error: FOLLOW_UP_CLAIM_MARKER,
    },
  ]);
  const stale = { id: db.rows("orders")[0].id as string, follow_up_attempts: 0 };
  await recordPreClaimFailure(db as never, stale, `${ORDER_SN}: could not read the order detail; left for a later run.`);
  const after = db.rows("orders")[0];
  assert.equal(after.follow_up_error, FOLLOW_UP_CLAIM_MARKER);
  assert.equal(after.follow_up_attempts, 1);
});

test("no pre-claim failure path uses the unconditional recordError", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./follow-up.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function followUpOnce("));
  const preClaim = fn.slice(0, fn.indexOf("follow_up_error: FOLLOW_UP_CLAIM_MARKER"));
  assert.ok(!preClaim.includes("recordError("), "pre-claim paths must use recordPreClaimFailure");
});
