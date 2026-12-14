/**
 * Gift-card orders: the part of the Shopee webhook that sells UnpackCard
 * gift codes, written against INJECTED dependencies so the decisions that
 * matter (what to issue, when to send, what to ACK) are unit-tested with
 * fakes instead of read and trusted.
 *
 * app/api/webhooks/shopee/route.ts cannot be imported by `node --test` (it
 * pulls in `next/server` and the `@/` alias), and this repo has no mocking
 * dependency. So the route is kept thin, and everything with a decision in it
 * lives here, taking a `GiftcardDeps` the route fills with the real
 * implementations (lib/giftcard-deps.ts) and lib/giftcard-orders.test.ts fills
 * with in-memory fakes. This module has no `@/` runtime import and no Supabase
 * import; it imports only TYPES from them. tsc still checks all of it.
 *
 * ── HOW A GIFT-CARD ORDER FLOWS ──────────────────────────────────────────
 *   paid push
 *     -> handleGiftcardItems(): which line items are gift cards (giftcard_listings)?
 *        the REST go to the existing game path untouched, so a gift card can
 *        never trip its no_mapping
 *     -> processGiftcardOrder():
 *          record order + lines (idempotent)
 *          -> ask UnpackCard for each line's codes (idempotent: same codes back)
 *          -> ONE chat message holding every code, behind the
 *             CLAIM -> SEND -> KEEP-OR-RELEASE latch on giftcard_orders.delivered_at
 *          -> the "Order Received" nudge, once, if the message just went out
 *          -> ship_order once, behind giftcard_orders.shipped_at
 *   cancelled push
 *     -> voidGiftcardOrderOnce(): void the unused codes, once, behind voided_at
 *
 * ── NO CODE IS EVER STORED ───────────────────────────────────────────────
 * Codes are derived by UnpackCard, so every time we need them we ask again.
 * Between the issue response and the chat send they live in local variables of
 * deliverOnce() and nowhere else: not the database, not a log line, not an
 * error string. safeDetail() additionally scrubs anything code-shaped from the
 * text we do persist, so a third party echoing a message back at us cannot
 * smuggle one into a column.
 *
 * ── WHAT TO ACK, AND WHY IT DIFFERS FROM THE GAME PATH ───────────────────
 * The game path's rule (see the long comment in the webhook route) is ACK
 * whenever the order row exists, because a buyer whose chat message failed can
 * still redeem at gameshare.space with their Order ID. THERE IS NO SUCH SECOND
 * ROUTE FOR A GIFT CODE: the chat message is the only way it reaches the buyer.
 * So the rule here is:
 *
 *   NACK (5xx, Shopee retries at 300 s / 1800 s / 10800 s) when NOTHING HAS
 *   BEEN PUT ON THE WIRE and an identical attempt could plausibly succeed:
 *     - the order could not be recorded, or its latch could not be read/claimed
 *     - UnpackCard could not be reached, or is not configured yet (retryable)
 *     - the chat send PROVABLY failed (the latch was released, so a retry
 *       really does send)
 *   ACK (2xx) when a retry cannot change the outcome, or the buyer may already
 *   have the message:
 *     - UnpackCard answered 401 / 400 / 409: ACTION REQUIRED, a human must act
 *     - the chat send was AMBIGUOUS (latch kept: a duplicate is the worse error)
 *     - the message went out; everything after it (nudge, ship, bookkeeping)
 *       can never change the answer
 *
 * Every retry is safe because every step is idempotent: issue returns the same
 * codes, the latch stops a second message, a second ship is stopped by its own
 * latch.
 *
 * Unlike the old game path this does not deliver partial orders: a message
 * holding some of the codes would be latched as "delivered" and the rest could
 * then never go out without a human clearing the latch. One failing line holds
 * the whole message and is flagged.
 */

import type { createAdminClient } from "@/utils/supabase/admin";
import {
  buildGiftCardMessage,
  buildGiftCardReceiptNudgeMessage,
  giftLineKey,
  splitGiftcardItems,
  type GiftApiFailure,
  type GiftLine,
  type GiftSplitItem,
  type IssueResult,
  type VoidResult,
} from "./unpackcard-giftcards.ts";

type AdminClient = ReturnType<typeof createAdminClient>;

/* ------------------------------------------------------------------------ */
/* Kill switches                                                             */
/* ------------------------------------------------------------------------ */

/**
 * The gift-card path is OFF unless SHOPEE_GIFTCARDS is exactly "true".
 *
 * With it off, the webhook behaves exactly as it did before this feature
 * existed: every line item goes to the game path, and a gift-card listing
 * would land there as no_mapping. Turn it on only after migration 0017 is
 * applied, giftcard_listings is seeded and UNPACKCARD_GIFT_SELLER_KEY is set.
 *
 * Same Vercel-bakes-env-vars trap as SHOPEE_AUTO_FULFILL: changing the value
 * in the dashboard does nothing to the deployment already serving traffic.
 * TO ACTUALLY TURN IT OFF: change the variable AND redeploy. See
 * docs/order-fulfillment-sop.md, "Gift cards (UnpackCard)".
 */
export function giftcardsEnabled(): boolean {
  return process.env.SHOPEE_GIFTCARDS === "true";
}

/**
 * The two existing switches, read here too because the admin Resend needs the
 * same answers the webhook uses. The env var names are the single source of
 * truth; keep these in step with autoShipEnabled() / receiptNudgeEnabled() in
 * the webhook route (ship is OFF unless "true", the nudge is ON unless
 * "false").
 */
export function giftcardAutoShipEnabled(): boolean {
  return process.env.SHOPEE_AUTO_SHIP === "true";
}
export function giftcardNudgeEnabled(): boolean {
  return process.env.SHOPEE_RECEIPT_NUDGE !== "false";
}

/* ------------------------------------------------------------------------ */
/* Types                                                                     */
/* ------------------------------------------------------------------------ */

export interface GiftcardOrderRow {
  order_sn: string;
  buyer_user_id: number | null;
  shop_id: number | null;
  delivered_at: string | null;
  delivery_attempts: number;
  delivery_error: string | null;
  shipped_at: string | null;
  ship_attempts: number;
  ship_error: string | null;
  voided_at: string | null;
  created_at: string;
}

export interface GiftcardLineRow {
  order_sn: string;
  line: string;
  item_id: number;
  model_id: number;
  coins: number;
  quantity: number;
  codes_issued_at: string | null;
  issue_error: string | null;
}

export type LatchKind = "delivery" | "ship" | "void";

/**
 * Persistence. Every method throws on a database error; callers decide what a
 * failure means. `claim` is the only one that carries a concurrency guarantee.
 */
export interface GiftcardStore {
  /** (item_id, model_id) -> coins for the given listing ids. Key is `${item_id}:${model_id}`. */
  readListings(itemIds: number[]): Promise<Map<string, number>>;
  /** Insert the order and its lines if they are not there. Never overwrites a latch. */
  recordOrder(
    order: { orderSn: string; buyerUserId: number | null; shopId: number | null },
    lines: GiftLine[],
  ): Promise<void>;
  readOrder(
    orderSn: string,
  ): Promise<{ order: GiftcardOrderRow; lines: GiftcardLineRow[] } | null>;
  markLineIssued(orderSn: string, line: string): Promise<void>;
  recordIssueError(orderSn: string, line: string, detail: string): Promise<void>;
  /**
   * CLAIM: set the latch where it is still null. Returns true for EXACTLY ONE
   * of any number of concurrent callers. The database enforces that, not the
   * process: two pushes can be in flight in two serverless instances.
   */
  claim(orderSn: string, kind: LatchKind): Promise<boolean>;
  /** RELEASE: clear the latch (and record why, where the kind has an error column). */
  release(orderSn: string, kind: LatchKind, detail: string | null): Promise<void>;
  /** Record why, without touching the latch. */
  recordError(orderSn: string, kind: LatchKind, detail: string): Promise<void>;
  /** Stamp voided_at if it is still null (the admin void path, which has no claim). */
  markVoided(orderSn: string): Promise<void>;
  /** Does a game `orders` row exist for this Shopee order? True means a mixed order. */
  hasGameOrder(orderSn: string): Promise<boolean>;
}

export interface GiftcardLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SendResult {
  sent: boolean;
  detail: string;
  ambiguous?: boolean;
}

export interface ShipResult {
  shipped: boolean;
  detail: string;
  ambiguous?: boolean;
}

export interface GiftcardDeps {
  store: GiftcardStore;
  issue: (params: { order: string; line: string; coins: number; quantity: number }) => Promise<IssueResult>;
  voidCodes: (params: { order: string; line?: string; reason?: string }) => Promise<VoidResult>;
  sendMessage: (params: {
    orderSn: string;
    text: string;
    shopId?: number;
    buyerUserId?: number;
  }) => Promise<SendResult>;
  ship: (params: { orderSn: string; shopId?: number }) => Promise<ShipResult>;
  /**
   * The order's payment state as lib/shopee-order-status.ts describePaymentState()
   * names it ("paid", "disputed", "unpaid", "cancelled", "unknown_status"),
   * read live from Shopee. Only the admin Resend asks: the webhook already has
   * the order detail. Throws when Shopee cannot be asked.
   */
  orderState: (params: { orderSn: string; shopId?: number }) => Promise<string>;
  log: GiftcardLogger;
  now?: () => string;
}

/** What the webhook needs back: the status-code decision and a short note. */
export interface GiftcardOutcome {
  /** true => 2xx. false => 5xx, inviting Shopee's retry schedule. */
  ack: boolean;
  /** Short operator-facing reason. Logged; never contains a code or a key. */
  note: string;
  /** true only when a message was accepted by Shopee ON THIS CALL. */
  sentNow: boolean;
}

/* ------------------------------------------------------------------------ */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------ */

const CODE_SHAPED = /UNPK-[A-Za-z0-9-]*/g;

/**
 * Make text from a third party safe to log and to store: anything shaped like
 * a gift code is replaced. The clients already build their detail strings from
 * status codes only; this is the second lock on the same door.
 */
export function safeDetail(text: string): string {
  return text.replace(CODE_SHAPED, "UNPK-[redacted]");
}

function errText(err: unknown): string {
  return safeDetail(err instanceof Error ? err.message : String(err));
}

/** `?? undefined`, not `?? 0`: a 0 would be sent to Shopee and bounce as invalid_to_id. */
function toOptionalId(id: number | null | undefined): number | undefined {
  return typeof id === "number" && Number.isFinite(id) && id > 0 ? id : undefined;
}

/* ------------------------------------------------------------------------ */
/* Split + process, called by the webhook                                    */
/* ------------------------------------------------------------------------ */

export interface HandleGiftcardItemsInput<T extends GiftSplitItem> {
  orderSn: string;
  shopId?: number;
  buyerUserId: number | null;
  items: T[];
  autoShip: boolean;
  nudge: boolean;
}

export interface GiftcardHandling<T> {
  /** Line items for the existing game path. Equal to the input when none is a gift card. */
  rest: T[];
  /** true when at least one line item was a gift card. */
  hadGiftItems: boolean;
  /**
   * true when gift cards could not be told apart from games (the listings
   * table could not be read). The caller must stop here with `outcome`: letting
   * the items fall into the game path would file a paid gift card as no_mapping.
   */
  abort: boolean;
  outcome: GiftcardOutcome | null;
}

/**
 * Take the gift-card items out of a paid order and deliver them; hand back
 * everything else for the game path.
 *
 * Never throws. A read failure on giftcard_listings is the one case that
 * aborts the whole push (NACK): nothing has been recorded, and until the table
 * can be read there is no telling a gift card from a game.
 */
export async function handleGiftcardItems<T extends GiftSplitItem>(
  deps: GiftcardDeps,
  input: HandleGiftcardItemsInput<T>,
): Promise<GiftcardHandling<T>> {
  const { orderSn, items } = input;

  let listings: Map<string, number>;
  try {
    listings = await deps.store.readListings([...new Set(items.map((i) => i.itemId))]);
  } catch (err) {
    deps.log.error(
      `[giftcard] ACTION REQUIRED — could not read giftcard_listings for ordersn=${orderSn}: ` +
        `${errText(err)}. Without it a gift card cannot be told from a game, so NOTHING was ` +
        `processed. Is migration 0017 applied? Returning 5xx so Shopee retries.`,
    );
    return {
      rest: items,
      hadGiftItems: false,
      abort: true,
      outcome: { ack: false, note: "giftcard_listings_unreadable", sentNow: false },
    };
  }

  const split = splitGiftcardItems(items, listings);
  if (split.giftLines.length === 0) {
    return { rest: items, hadGiftItems: false, abort: false, outcome: null };
  }

  for (const l of split.assumedQuantity) {
    deps.log.warn(
      `[giftcard] ordersn=${orderSn} line ${l.line}: Shopee gave no usable quantity, issuing 1. ` +
        `If the buyer paid for more, add the difference by hand.`,
    );
  }
  for (const { line, reason } of split.invalid) {
    deps.log.error(
      `[giftcard] ACTION REQUIRED — ordersn=${orderSn} line ${line.line}: ${reason}. This line was ` +
        `NOT issued. The buyer has paid: issue the codes by hand or refund this line.`,
    );
  }

  const invalidLines = new Set(split.invalid.map((x) => x.line.line));
  const issuable = split.giftLines.filter((l) => !invalidLines.has(l.line));

  if (issuable.length === 0) {
    // Nothing a retry could issue. A real, flagged problem; ACK so Shopee stops.
    return {
      rest: split.rest,
      hadGiftItems: true,
      abort: false,
      outcome: { ack: true, note: "giftcard_invalid_quantity", sentNow: false },
    };
  }

  const outcome = await processGiftcardOrder(deps, {
    orderSn,
    shopId: input.shopId,
    buyerUserId: input.buyerUserId,
    lines: issuable,
    hasGameItems: split.rest.length > 0,
    autoShip: input.autoShip,
    nudge: input.nudge,
  });

  return { rest: split.rest, hadGiftItems: true, abort: false, outcome };
}

export interface ProcessGiftcardOrderInput {
  orderSn: string;
  shopId?: number;
  buyerUserId: number | null;
  lines: GiftLine[];
  /** The order also carries game items: the game path ships it and nudges it. */
  hasGameItems: boolean;
  autoShip: boolean;
  nudge: boolean;
}

/**
 * Record, issue, deliver, nudge and ship one gift-card order. Never throws.
 * See the module docblock for the ACK rule this implements.
 */
export async function processGiftcardOrder(
  deps: GiftcardDeps,
  input: ProcessGiftcardOrderInput,
): Promise<GiftcardOutcome> {
  const { orderSn, shopId, buyerUserId, lines } = input;
  const { store, log } = deps;

  try {
    // ── 1. Record (idempotent) ───────────────────────────────────────────
    try {
      await store.recordOrder({ orderSn, buyerUserId, shopId: shopId ?? null }, lines);
    } catch (err) {
      log.error(
        `[giftcard] could not record ordersn=${orderSn}: ${errText(err)}. Nothing was issued or ` +
          `sent. Returning 5xx so Shopee retries (is migration 0017 applied?).`,
      );
      return { ack: false, note: "giftcard_record_failed", sentNow: false };
    }

    // ── 2. Read the latch state ──────────────────────────────────────────
    let current: Awaited<ReturnType<GiftcardStore["readOrder"]>>;
    try {
      current = await store.readOrder(orderSn);
    } catch (err) {
      log.error(
        `[giftcard] could not read ordersn=${orderSn} back to decide on delivery: ${errText(err)}. ` +
          `Nothing was sent. Returning 5xx so Shopee retries.`,
      );
      return { ack: false, note: "giftcard_read_failed", sentNow: false };
    }
    if (!current) {
      log.error(`[giftcard] ordersn=${orderSn} was recorded but cannot be read back. Returning 5xx.`);
      return { ack: false, note: "giftcard_read_failed", sentNow: false };
    }

    // ── 3. Deliver, unless a previous push already did ───────────────────
    let sentNow = false;
    let delivered = current.order.delivered_at !== null;

    if (delivered) {
      log.info(
        `[giftcard] ordersn=${orderSn} already has delivered_at set; not issuing or sending again.`,
      );
    } else {
      const result = await deliverOnce(deps, {
        orderSn,
        lines: current.lines.map(rowToLine),
        shopId: shopId ?? toOptionalId(current.order.shop_id),
        buyerUserId: toOptionalId(buyerUserId) ?? toOptionalId(current.order.buyer_user_id),
      });
      if (result.status !== "sent" && result.status !== "ambiguous") {
        return { ack: result.ack, note: result.note, sentNow: false };
      }
      sentNow = result.status === "sent";
      delivered = true;
    }

    // ── 4. The nudge and the ship call: never able to change the ACK ─────
    if (!input.hasGameItems) {
      if (sentNow && input.nudge) {
        await sendNudgeOnce(deps, {
          orderSn,
          shopId: shopId ?? toOptionalId(current.order.shop_id),
          buyerUserId: toOptionalId(buyerUserId) ?? toOptionalId(current.order.buyer_user_id),
        });
      }
      if (input.autoShip && delivered) {
        await shipOnce(deps, { orderSn, shopId: shopId ?? toOptionalId(current.order.shop_id) });
      }
    }

    return { ack: true, note: sentNow ? "giftcard_delivered" : "giftcard_already_delivered", sentNow };
  } catch (err) {
    // Last line of defence. Everything above is meant to be total; if
    // something is not, say so loudly. 5xx only because we cannot prove the
    // message went out, and every step is idempotent so a retry is safe.
    log.error(
      `[giftcard] unexpected error for ordersn=${orderSn}: ${errText(err)}. Returning 5xx so ` +
        `Shopee retries; every step is idempotent.`,
    );
    return { ack: false, note: "giftcard_unexpected", sentNow: false };
  }
}

function rowToLine(row: GiftcardLineRow): GiftLine {
  return {
    line: row.line,
    itemId: row.item_id,
    modelId: row.model_id,
    coins: row.coins,
    quantity: row.quantity,
  };
}

/* ------------------------------------------------------------------------ */
/* Issue + deliver: CLAIM -> SEND -> KEEP-OR-RELEASE                         */
/* ------------------------------------------------------------------------ */

type DeliverStatus = "sent" | "ambiguous" | "held";

interface DeliverResult {
  status: DeliverStatus;
  ack: boolean;
  note: string;
  detail: string;
}

/**
 * Ask UnpackCard for every line's codes, then send them in ONE message, at
 * most once, ever.
 *
 * Same protocol as deliverGameOnce() in the webhook route, and for the same
 * reason: two Shopee retries can be in flight in two serverless instances, and
 * lib/shopee-chat.ts has no memory ("call it twice and it sends twice"), so the
 * exactly-once guarantee has to be enforced by the DATABASE.
 *
 *   1. Issue every line. Idempotent, so two concurrent callers harmlessly get
 *      the same codes. Any failure holds the whole message (see the module
 *      docblock): record issue_error per line, send nothing.
 *   2. CLAIM giftcard_orders.delivered_at with `... where delivered_at is
 *      null`. Postgres serialises the two updates; exactly one caller matches a
 *      row. Do NOT replace this with a read-then-write.
 *   3. SEND.
 *   4. On success, or an AMBIGUOUS failure (the message may have landed), KEEP
 *      the latch: a possibly-duplicate message is the worse outcome, because
 *      the codes are not recoverable by the buyer any other way and a human can
 *      check the chat thread. On a PROVEN failure, RELEASE the latch and
 *      record why, so the row shows in the admin as undelivered and a retry or
 *      a Resend really does send.
 *
 * Shared by the webhook and the admin Resend: both are "deliver this order
 * once", and the latch is what stops them from ever both succeeding.
 */
export async function deliverOnce(
  deps: GiftcardDeps,
  { orderSn, lines, shopId, buyerUserId }: {
    orderSn: string;
    lines: GiftLine[];
    shopId?: number;
    buyerUserId?: number;
  },
): Promise<DeliverResult> {
  const { store, log } = deps;

  // ── 1. Issue ────────────────────────────────────────────────────────────
  const issued: Array<{ coins: number; codes: string[] }> = [];
  const failures: Array<{ line: string; failure: GiftApiFailure }> = [];

  for (const l of lines) {
    // `result` is the only holder of live codes; it goes out of scope with this loop.
    const result = await deps.issue({
      order: orderSn,
      line: l.line,
      coins: l.coins,
      quantity: l.quantity,
    });
    if (result.ok) {
      issued.push({ coins: result.coins, codes: result.codes });
      try {
        await store.markLineIssued(orderSn, l.line);
      } catch (err) {
        log.warn(`[giftcard] ordersn=${orderSn} line ${l.line}: could not stamp codes_issued_at: ${errText(err)}`);
      }
    } else {
      failures.push({ line: l.line, failure: result });
      try {
        await store.recordIssueError(orderSn, l.line, safeDetail(result.detail));
      } catch (err) {
        log.warn(`[giftcard] ordersn=${orderSn} line ${l.line}: could not record issue_error: ${errText(err)}`);
      }
    }
  }

  if (failures.length > 0) {
    // A retry helps only if EVERY failure is one a retry can fix: with one
    // permanent failure the message is held whatever the others do.
    const retryable = failures.every((f) => f.failure.retryable);
    const summary = failures.map((f) => `${f.line}: ${safeDetail(f.failure.detail)}`).join(" | ");
    if (retryable) {
      log.error(
        `[giftcard] ordersn=${orderSn} codes could not be issued yet (nothing sent): ${summary}. ` +
          `Returning 5xx so Shopee retries; if it keeps failing the order waits in /admin with a Resend button.`,
      );
      return { status: "held", ack: false, note: "giftcard_issue_retry", detail: summary };
    }
    log.error(
      `[giftcard] ACTION REQUIRED — ordersn=${orderSn} is PAID but UnpackCard refused to issue ` +
        `its codes and a retry cannot change that: ${summary}. The buyer has NOT been sent ` +
        `anything. Fix the cause (401 = seller key; 409 = the order line was issued before with a ` +
        `different coins/quantity; 400 = a bug in our request), then press Resend in /admin. ` +
        `Returning 200 — Shopee retrying cannot fix this.`,
    );
    return { status: "held", ack: true, note: "giftcard_issue_rejected", detail: summary };
  }

  // ── 2. Build the message ────────────────────────────────────────────────
  let text: string;
  try {
    text = buildGiftCardMessage({ orderSn, lines: issued });
  } catch (err) {
    const detail = errText(err);
    log.error(
      `[giftcard] ACTION REQUIRED — ordersn=${orderSn}: could not build the message: ${detail}. ` +
        `Nothing was sent. Press Resend in /admin after fixing it.`,
    );
    await safeRecordError(deps, orderSn, "delivery", detail);
    return { status: "held", ack: true, note: "giftcard_message_unbuildable", detail };
  }

  // ── 3. Claim ────────────────────────────────────────────────────────────
  let claimed: boolean;
  try {
    claimed = await store.claim(orderSn, "delivery");
  } catch (err) {
    log.error(
      `[giftcard] failed to claim the delivery slot for ordersn=${orderSn}: ${errText(err)}. ` +
        `Not sending (an unclaimed send could duplicate). Returning 5xx so Shopee retries.`,
    );
    return { status: "held", ack: false, note: "giftcard_claim_failed", detail: errText(err) };
  }
  if (!claimed) {
    log.info(
      `[giftcard] delivery slot for ordersn=${orderSn} was claimed by a concurrent push; not sending.`,
    );
    return { status: "held", ack: true, note: "giftcard_claimed_elsewhere", detail: "claimed elsewhere" };
  }

  // ── 4. Send ─────────────────────────────────────────────────────────────
  const result = await deps.sendMessage({ orderSn, text, shopId, buyerUserId });

  // ── 5. Keep or release ──────────────────────────────────────────────────
  if (result.sent) {
    log.info(`[giftcard] ordersn=${orderSn} delivered: ${safeDetail(result.detail)}`);
    return { status: "sent", ack: true, note: "giftcard_delivered", detail: result.detail };
  }

  const detail = safeDetail(result.detail);

  if (result.ambiguous) {
    log.error(
      `[giftcard] ordersn=${orderSn} delivery AMBIGUOUS — latch KEPT, no auto-resend. A human ` +
        `should check the Shopee chat thread before doing anything. If the buyer did NOT get it, ` +
        `clear giftcard_orders.delivered_at for this order and press Resend. ${detail}`,
    );
    await safeRecordError(deps, orderSn, "delivery", detail);
    return { status: "ambiguous", ack: true, note: "giftcard_delivery_ambiguous", detail };
  }

  log.error(
    `[giftcard] ordersn=${orderSn} delivery failed (proven not sent) — releasing the latch so it ` +
      `can be resent. Returning 5xx so Shopee retries (there is no other way for the buyer to get ` +
      `the codes). ${detail}`,
  );
  try {
    await store.release(orderSn, "delivery", detail);
  } catch (err) {
    log.error(
      `[giftcard] ordersn=${orderSn} was NOT delivered and the latch could not be released: ` +
        `${errText(err)}. This row will look delivered but is not: clear ` +
        `giftcard_orders.delivered_at by hand, then press Resend.`,
    );
    // A retry would find the latch set and send nothing, so it cannot help.
    return { status: "held", ack: true, note: "giftcard_release_failed", detail };
  }
  return { status: "held", ack: false, note: "giftcard_send_failed", detail };
}

async function safeRecordError(
  deps: GiftcardDeps,
  orderSn: string,
  kind: LatchKind,
  detail: string,
): Promise<void> {
  try {
    await deps.store.recordError(orderSn, kind, safeDetail(detail));
  } catch (err) {
    deps.log.error(`[giftcard] could not write the ${kind} error for ordersn=${orderSn}: ${errText(err)}`);
  }
}

/**
 * The once-per-order "press Order Received" message, straight after the
 * delivery message.
 *
 * Exactly-once WITHOUT its own column, by the same argument as the game path's
 * sendReceiptNudge: it is sent only when THIS call put the delivery message on
 * the wire, and that message is latched by the database, so a Shopee retry
 * finds it already delivered, sends nothing, and the nudge is skipped. The
 * cost is that a serverless instance dying between the two messages loses the
 * nudge for that order for good, which costs the buyer nothing.
 *
 * Never throws; never changes the ACK.
 */
async function sendNudgeOnce(
  deps: GiftcardDeps,
  { orderSn, shopId, buyerUserId }: { orderSn: string; shopId?: number; buyerUserId?: number },
): Promise<void> {
  try {
    const result = await deps.sendMessage({
      orderSn,
      text: buildGiftCardReceiptNudgeMessage({ orderSn }),
      shopId,
      buyerUserId,
    });
    deps.log.info(
      result.sent
        ? `[giftcard] ordersn=${orderSn} receipt nudge sent.`
        : `[giftcard] ordersn=${orderSn} receipt nudge NOT sent (the buyer is unaffected): ${safeDetail(result.detail)}`,
    );
  } catch (err) {
    deps.log.info(`[giftcard] ordersn=${orderSn} receipt nudge threw (the buyer is unaffected): ${errText(err)}`);
  }
}

/**
 * Mark the order Shipped on Shopee, at most once, behind giftcard_orders.shipped_at.
 *
 * Same CLAIM -> CALL -> KEEP-OR-RELEASE protocol as shipOnce() in the webhook
 * route, for the same reason. Called only once the delivery message is out (or
 * was latched by an earlier push): an order must not read as shipped while the
 * buyer holds nothing. An ambiguous message counts as out, because shipping
 * only stops Shopee auto-cancelling for non-shipment, and a cancel can still
 * void the codes.
 *
 * Only for an order with NO game items; a mixed order is shipped by the game
 * path, and a second ship_order call would be a second change of state.
 *
 * Never throws; never changes the ACK.
 */
export async function shipOnce(
  deps: GiftcardDeps,
  { orderSn, shopId }: { orderSn: string; shopId?: number },
): Promise<void> {
  const { store, log } = deps;
  try {
    const current = await store.readOrder(orderSn);
    if (!current) {
      log.error(`[giftcard] could not read ordersn=${orderSn} to decide on shipping; the order IS delivered.`);
      return;
    }
    if (current.order.shipped_at !== null) {
      log.info(`[giftcard] ordersn=${orderSn} already has shipped_at set; not calling ship_order again.`);
      return;
    }

    const claimed = await store.claim(orderSn, "ship");
    if (!claimed) {
      log.info(`[giftcard] ship slot for ordersn=${orderSn} was claimed by a concurrent push; not calling ship_order.`);
      return;
    }

    const result = await deps.ship({ orderSn, shopId });
    if (result.shipped) {
      log.info(`[giftcard] ordersn=${orderSn} shipped: ${safeDetail(result.detail)}`);
      return;
    }

    const detail = safeDetail(result.detail);
    if (result.ambiguous) {
      log.error(
        `[giftcard] ordersn=${orderSn} ship AMBIGUOUS — latch KEPT, no auto-retry. Check the order's ` +
          `status in Seller Centre before retrying. ${detail}`,
      );
      await safeRecordError(deps, orderSn, "ship", detail);
      return;
    }

    log.error(
      `[giftcard] ordersn=${orderSn} ship_order failed (proven not shipped) — releasing the latch ` +
        `so it can be retried. ${detail}`,
    );
    try {
      await store.release(orderSn, "ship", detail);
    } catch (err) {
      log.error(
        `[giftcard] ordersn=${orderSn} was NOT shipped and the latch could not be released: ` +
          `${errText(err)}. Clear giftcard_orders.shipped_at by hand.`,
      );
    }
  } catch (err) {
    log.error(
      `[giftcard] ship bookkeeping threw for ordersn=${orderSn} (the order IS delivered; only the ` +
        `Shopee-side ship status is affected): ${errText(err)}`,
    );
  }
}

/* ------------------------------------------------------------------------ */
/* Cancellation                                                              */
/* ------------------------------------------------------------------------ */

/**
 * When Shopee reports a gift-card order CANCELLED, void the codes that were
 * never used, at most once, behind giftcard_orders.voided_at.
 *
 * Why this exists: Shopee refunds a cancelled order, and a code that was sent
 * but never redeemed would otherwise be free coins. Voiding first and
 * refunding second is the order the demo's "Refund before the code is used"
 * card promises.
 *
 * ── WHY A FAILED VOID RELEASES THE LATCH WHATEVER THE FAILURE ────────────
 * The other two latches keep on an ambiguous failure because repeating a chat
 * message or a ship call can do harm. Voiding is idempotent on UnpackCard's
 * side, so repeating it is harmless, and NOT voiding is the dangerous
 * direction. A later CANCELLED push (or the admin button) may simply try again.
 *
 * Codes already redeemed cannot be voided. They come back in `redeemed` and
 * are logged as ACTION REQUIRED with last 4, player and time: that is the
 * evidence for refusing a refund, and it is what the admin view shows.
 *
 * Does nothing if no giftcard_orders row exists. Never throws.
 */
export async function voidGiftcardOrderOnce(
  deps: GiftcardDeps,
  { orderSn }: { orderSn: string },
): Promise<{ voided: number | null; redeemed: number | null; note: string }> {
  const { store, log } = deps;
  try {
    const current = await store.readOrder(orderSn);
    if (!current) {
      return { voided: null, redeemed: null, note: "no_giftcard_order" };
    }
    if (current.order.voided_at !== null) {
      log.info(`[giftcard] ordersn=${orderSn} already has voided_at set; not voiding again.`);
      return { voided: null, redeemed: null, note: "already_voided" };
    }

    const claimed = await store.claim(orderSn, "void");
    if (!claimed) {
      log.info(`[giftcard] void slot for ordersn=${orderSn} was claimed by a concurrent push.`);
      return { voided: null, redeemed: null, note: "void_claimed_elsewhere" };
    }

    const result = await deps.voidCodes({ order: orderSn, reason: "shopee_order_cancelled" });
    if (!result.ok) {
      log.error(
        `[giftcard] ACTION REQUIRED — ordersn=${orderSn} was CANCELLED but its codes could not be ` +
          `voided: ${safeDetail(result.detail)}. Releasing the latch. Press "Void unused codes" in ` +
          `/admin BEFORE refunding anyone.`,
      );
      try {
        await store.release(orderSn, "void", null);
      } catch (err) {
        log.error(`[giftcard] ordersn=${orderSn} void latch could not be released: ${errText(err)}`);
      }
      return { voided: null, redeemed: null, note: "void_failed" };
    }

    log.info(`[giftcard] ordersn=${orderSn} cancelled: voided ${result.voided} unused code(s).`);
    if (result.redeemed.length > 0) {
      const used = result.redeemed
        .map((r) => `…${r.last4} (${r.coins} coins) by ${r.player ?? "unknown"} at ${r.redeemedAt ?? "unknown time"}`)
        .join("; ");
      log.error(
        `[giftcard] ACTION REQUIRED — ordersn=${orderSn} was CANCELLED but ${result.redeemed.length} ` +
          `code(s) were ALREADY REDEEMED and cannot be taken back: ${used}. Do not refund those; send ` +
          `this to Shopee if the buyer disputes.`,
      );
    }
    return { voided: result.voided, redeemed: result.redeemed.length, note: "voided" };
  } catch (err) {
    log.error(`[giftcard] void bookkeeping threw for ordersn=${orderSn}: ${errText(err)}`);
    return { voided: null, redeemed: null, note: "void_threw" };
  }
}

/* ------------------------------------------------------------------------ */
/* Admin: resend                                                             */
/* ------------------------------------------------------------------------ */

export type ResendResult =
  | { ok: true; message: string }
  | { ok: false; status: number; error: string };

/**
 * Admin "Resend": deliver an order that has not been delivered.
 *
 * Allowed ONLY while delivered_at is null. That is the whole safety of the
 * button: the same latch the webhook uses decides, so pressing Resend while a
 * push is mid-send, or twice, cannot put two messages in a buyer's chat. An
 * ambiguous send leaves delivered_at set on purpose (see deliverOnce); the
 * recovery for that is in the SOP and starts with looking at the chat thread.
 *
 * Re-issuing returns the SAME codes (UnpackCard derives them), so a Resend can
 * never create a second set. Coins and quantity come from the stored lines,
 * exactly as the first call sent them, so there is no 409.
 *
 * After a successful send it does what the webhook would have: the nudge, and
 * the ship call, unless the order also has game items (then the game path owns
 * both). Both obey their usual env switches.
 *
 * It asks Shopee for the order's CURRENT status first and sends only while it
 * is "paid" (merge with the 2026-12-08 hardening, 2026-12-14). The webhook
 * delivers nothing while a buyer's cancellation or return request is open
 * (IN_CANCEL / TO_RETURN, "disputed") or once the order is CANCELLED, and a
 * held order's red row must not become a way round that: a refund does not
 * take codes back. A CANCELLED order whose void failed (voided_at released)
 * is caught here too. If Shopee cannot be asked, nothing is sent.
 */
export async function resendGiftcardOrder(
  deps: GiftcardDeps,
  { orderSn }: { orderSn: string },
): Promise<ResendResult> {
  const { store, log } = deps;

  let current: Awaited<ReturnType<GiftcardStore["readOrder"]>>;
  try {
    current = await store.readOrder(orderSn);
  } catch (err) {
    return { ok: false, status: 500, error: errText(err) };
  }
  if (!current) return { ok: false, status: 404, error: "No gift-card order with that order number." };
  if (current.order.delivered_at !== null) {
    return {
      ok: false,
      status: 409,
      error:
        "This order is already marked delivered, so Resend is refused (it could put a second " +
        "message in the buyer's chat). If the buyer never got it, check the Shopee chat thread first.",
    };
  }
  if (current.order.voided_at !== null) {
    return {
      ok: false,
      status: 409,
      error: "This order's codes were voided (it was cancelled or refunded). Resending would send dead codes.",
    };
  }
  if (current.lines.length === 0) {
    return { ok: false, status: 409, error: "This order has no lines recorded; nothing to send." };
  }

  const shopId = toOptionalId(current.order.shop_id);
  const buyerUserId = toOptionalId(current.order.buyer_user_id);

  let state: string;
  try {
    state = await deps.orderState({ orderSn, shopId });
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: `Could not read this order's status from Shopee, so nothing was sent. Try again shortly. (${safeDetail(errText(err))})`,
    };
  }
  if (state !== "paid") {
    const why =
      state === "disputed"
        ? "the buyer has asked to cancel or return it (IN_CANCEL / TO_RETURN). Decide the request in " +
          "Seller Centre first: if it is rejected, the next Shopee push delivers the codes; if it is " +
          "accepted, the cancellation voids them."
        : state === "cancelled"
          ? "it is CANCELLED. Sending codes to a refunded buyer gives them away; press Void unused codes " +
            "instead if the void did not complete."
          : `its Shopee status is "${state}", not paid.`;
    return { ok: false, status: 409, error: `Resend refused: ${why}` };
  }

  const result = await deliverOnce(deps, {
    orderSn,
    lines: current.lines.map(rowToLine),
    shopId,
    buyerUserId,
  });

  if (result.status === "held") {
    return { ok: false, status: 502, error: `Not sent: ${result.detail}` };
  }
  if (result.status === "ambiguous") {
    return {
      ok: false,
      status: 502,
      error:
        `Shopee did not confirm the send, so it may or may not have arrived. Check the Shopee chat ` +
        `thread before doing anything else. ${result.detail}`,
    };
  }

  // Sent. Do the rest of the webhook's after-delivery work.
  let mixed = false;
  try {
    mixed = await store.hasGameOrder(orderSn);
  } catch (err) {
    // Unknown means we must not guess: shipping a mixed order twice is worse
    // than leaving a gift-card order to be shipped by hand.
    mixed = true;
    log.warn(`[giftcard] ordersn=${orderSn}: could not tell whether this order has game items (${errText(err)}); skipping nudge and ship.`);
  }
  if (!mixed) {
    if (giftcardNudgeEnabled()) await sendNudgeOnce(deps, { orderSn, shopId, buyerUserId });
    if (giftcardAutoShipEnabled()) await shipOnce(deps, { orderSn, shopId });
  }
  return { ok: true, message: "Sent. The buyer has the codes in Shopee chat." };
}

/* ------------------------------------------------------------------------ */
/* Supabase store                                                            */
/* ------------------------------------------------------------------------ */

const LATCH_COLUMNS = {
  delivery: { at: "delivered_at", attempts: "delivery_attempts", error: "delivery_error" },
  ship: { at: "shipped_at", attempts: "ship_attempts", error: "ship_error" },
  void: { at: "voided_at", attempts: null, error: null },
} as const;

/** The service-role-backed store. Every method throws on a database error. */
export function createGiftcardStore(supabase: AdminClient, now: () => string = () => new Date().toISOString()): GiftcardStore {
  return {
    async readListings(itemIds) {
      const out = new Map<string, number>();
      if (itemIds.length === 0) return out;
      const { data, error } = await supabase
        .from("giftcard_listings")
        .select("item_id, model_id, coins")
        .in("item_id", itemIds);
      if (error) throw new Error(error.message);
      for (const row of (data ?? []) as Array<{ item_id: number; model_id: number; coins: number }>) {
        out.set(giftLineKey(row.item_id, row.model_id), row.coins);
      }
      return out;
    },

    async recordOrder({ orderSn, buyerUserId, shopId }, lines) {
      // ignoreDuplicates => ON CONFLICT DO NOTHING: a retry must never reset a latch.
      const { error } = await supabase
        .from("giftcard_orders")
        .upsert(
          { order_sn: orderSn, buyer_user_id: buyerUserId, shop_id: shopId },
          { onConflict: "order_sn", ignoreDuplicates: true },
        );
      if (error) throw new Error(error.message);

      if (buyerUserId !== null) {
        // A first push that had no buyer id must not leave Resend unaddressable.
        const { error: fillError } = await supabase
          .from("giftcard_orders")
          .update({ buyer_user_id: buyerUserId })
          .eq("order_sn", orderSn)
          .is("buyer_user_id", null);
        if (fillError) throw new Error(fillError.message);
      }

      const { error: lineError } = await supabase.from("giftcard_order_lines").upsert(
        lines.map((l) => ({
          order_sn: orderSn,
          line: l.line,
          item_id: l.itemId,
          model_id: l.modelId,
          coins: l.coins,
          quantity: l.quantity,
        })),
        { onConflict: "order_sn,line", ignoreDuplicates: true },
      );
      if (lineError) throw new Error(lineError.message);
    },

    async readOrder(orderSn) {
      const { data: order, error } = await supabase
        .from("giftcard_orders")
        .select("*")
        .eq("order_sn", orderSn)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!order) return null;
      const { data: lines, error: lineError } = await supabase
        .from("giftcard_order_lines")
        .select("*")
        .eq("order_sn", orderSn)
        .order("line", { ascending: true });
      if (lineError) throw new Error(lineError.message);
      return { order: order as GiftcardOrderRow, lines: (lines ?? []) as GiftcardLineRow[] };
    },

    async markLineIssued(orderSn, line) {
      const { error } = await supabase
        .from("giftcard_order_lines")
        .update({ codes_issued_at: now(), issue_error: null })
        .eq("order_sn", orderSn)
        .eq("line", line);
      if (error) throw new Error(error.message);
    },

    async recordIssueError(orderSn, line, detail) {
      const { error } = await supabase
        .from("giftcard_order_lines")
        .update({ issue_error: detail })
        .eq("order_sn", orderSn)
        .eq("line", line);
      if (error) throw new Error(error.message);
    },

    async claim(orderSn, kind) {
      const cols = LATCH_COLUMNS[kind];
      const patch: Record<string, unknown> = { [cols.at]: now() };
      if (cols.attempts) {
        // Approximate under concurrency (read-then-write): a diagnostic
        // counter, not the latch. The latch is the `is null` predicate below.
        const { data: row, error: readError } = await supabase
          .from("giftcard_orders")
          .select(cols.attempts)
          .eq("order_sn", orderSn)
          .maybeSingle();
        if (readError) throw new Error(readError.message);
        const before = (row as Record<string, number | null> | null)?.[cols.attempts] ?? 0;
        patch[cols.attempts] = before + 1;
      }
      if (cols.error) patch[cols.error] = null;

      const { data, error } = await supabase
        .from("giftcard_orders")
        .update(patch)
        .eq("order_sn", orderSn)
        .is(cols.at, null)
        .select("order_sn");
      if (error) throw new Error(error.message);
      return Array.isArray(data) && data.length > 0;
    },

    async release(orderSn, kind, detail) {
      const cols = LATCH_COLUMNS[kind];
      const patch: Record<string, unknown> = { [cols.at]: null };
      if (cols.error) patch[cols.error] = detail;
      const { error } = await supabase.from("giftcard_orders").update(patch).eq("order_sn", orderSn);
      if (error) throw new Error(error.message);
    },

    async recordError(orderSn, kind, detail) {
      const cols = LATCH_COLUMNS[kind];
      if (!cols.error) return;
      const { error } = await supabase
        .from("giftcard_orders")
        .update({ [cols.error]: detail })
        .eq("order_sn", orderSn);
      if (error) throw new Error(error.message);
    },

    async markVoided(orderSn) {
      const { error } = await supabase
        .from("giftcard_orders")
        .update({ voided_at: now() })
        .eq("order_sn", orderSn)
        .is("voided_at", null);
      if (error) throw new Error(error.message);
    },

    async hasGameOrder(orderSn) {
      const { data, error } = await supabase
        .from("orders")
        .select("id")
        .eq("shopee_order_id", orderSn)
        .limit(1);
      if (error) throw new Error(error.message);
      return Array.isArray(data) && data.length > 0;
    },
  };
}
