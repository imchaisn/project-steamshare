/**
 * Shopee order-status classification — the money gate for automated delivery.
 *
 * Moved out of lib/shopee-api.ts (which re-exports everything here) so it can
 * be unit-tested on bare `node --test`: shopee-api.ts imports through the `@/`
 * tsconfig alias, which Node cannot resolve, so nothing in it was testable.
 * This file has no imports at all and must stay that way.
 */

/**
 * Statuses an order can only reach AFTER money changed hands, AND in which it
 * is safe to hand over account access.
 *
 * CONFIRMED — present in the OrderStatus enum transcribed from the doc page by
 * congminh1254/shopee-sdk src/schemas/order.ts: READY_TO_SHIP, PROCESSED,
 * SHIPPED, COMPLETED. (IN_CANCEL is in that enum too, but is classified as
 * DISPUTED below — see there.)
 */
const CONFIRMED_PAID_STATUSES = ["READY_TO_SHIP", "PROCESSED", "SHIPPED", "COMPLETED"] as const;

/**
 * Also post-payment, but sourced only from a second-tier transcription (the Go
 * bindings at pkg.go.dev/github.com/wjp-letgo/shopeego/order). Kept in a
 * separate constant so the confidence difference stays visible in the code
 * rather than only in a comment.
 *
 * Both are post-payment by construction — you cannot retry a shipment or
 * confirm receipt of goods on an order that was never paid — so including them
 * cannot cause the DANGEROUS direction of error (granting account access to an
 * unpaid order). (TO_RETURN was in this list too; it is DISPUTED now.)
 */
const LIKELY_PAID_STATUSES = ["RETRY_SHIP", "TO_CONFIRM_RECEIVE"] as const;

const PAID_STATUSES: ReadonlySet<string> = new Set<string>([
  ...CONFIRMED_PAID_STATUSES,
  ...LIKELY_PAID_STATUSES,
]);

/**
 * Paid, but the buyer is trying to get the money back. Credentials must NEVER
 * be allocated or sent in these states.
 *
 * "Money changed hands" is not the same as "safe to hand over access":
 *   - IN_CANCEL — the buyer has REQUESTED a cancellation on an unshipped order.
 *     If the seller does not respond, Shopee auto-accepts it and refunds them.
 *   - TO_RETURN — a return/refund is in progress.
 * Handing a shared account's password to either buyer gives away working
 * access that the refund does not take back (finding 2026-12-08). Both used to
 * be classified "paid".
 */
const DISPUTED_STATUSES: ReadonlySet<string> = new Set<string>(["IN_CANCEL", "TO_RETURN"]);

/**
 * Statuses that definitively mean "do not deliver".
 *
 * UNPAID and CANCELLED are in the confirmed enum. PENDING is the status the
 * request_order_status_pending flag opts us into: payment under verification,
 * explicitly NOT settled.
 */
const NEVER_PAID_STATUSES: ReadonlySet<string> = new Set<string>([
  "UNPAID",
  "PENDING",
  "CANCELLED",
]);

/**
 * - paid           — fulfil and deliver.
 * - disputed       — paid, but a cancellation or return is open. Never deliver.
 * - unpaid         — UNPAID / PENDING. Shopee pushes again when it changes.
 * - cancelled      — CANCELLED. Never deliver.
 * - unknown_status — a status this file has never heard of, or a paid status
 *                    with no pay_time. Escalate; never treat as paid.
 */
export type ShopeePaymentState = "paid" | "disputed" | "unpaid" | "cancelled" | "unknown_status";

/** The two fields of an order detail the classification reads. */
export interface OrderStatusFacts {
  orderStatus: string;
  /** Unix seconds. Null when Shopee did not return pay_time — i.e. never paid. */
  payTime: number | null;
}

/**
 * Classify an order's payment state.
 *
 * HONESTY ABOUT WHAT IS AND IS NOT CONFIRMED.
 *
 *   - The enum values above ARE sourced, not invented. But open.shopee.com
 *     blocks this environment, so they come from SDKs transcribing the doc
 *     page rather than from the page itself. That is one step removed from
 *     primary, which is exactly why an unrecognised status returns
 *     "unknown_status" instead of being optimistically bucketed.
 *   - The list is NOT proven exhaustive. INVOICE_PENDING appears in one
 *     transcription and not in the others. It is a Brazil-market invoicing
 *     state and is intentionally absent from every set here — a Malaysian shop
 *     should never see it, and if it ever appears it will surface as
 *     "unknown_status" and get looked at by a human.
 *   - So "paid" ALSO requires pay_time, whose doc description is unambiguous:
 *     "The time when the order status is updated from UNPAID to PAID". A
 *     status string we half-trust AND a timestamp Shopee only writes at
 *     payment is a much stronger conjunction than either signal alone.
 *
 * "disputed" is returned for IN_CANCEL / TO_RETURN whether or not pay_time is
 * set: either way the answer is "do not deliver", and the caller logs it.
 */
export function describePaymentState(detail: OrderStatusFacts): ShopeePaymentState {
  const status = detail.orderStatus.trim().toUpperCase();

  if (status === "CANCELLED") return "cancelled";
  if (NEVER_PAID_STATUSES.has(status)) return "unpaid";
  if (DISPUTED_STATUSES.has(status)) return "disputed";
  if (!PAID_STATUSES.has(status)) return "unknown_status";

  // Recognised post-payment status but no pay_time: either Shopee withheld the
  // optional field, or our reading of the status is wrong. Either way it is not
  // a confident "paid", and this pipeline gives away a password on "paid", so
  // it refuses rather than delivers.
  if (detail.payTime === null || detail.payTime <= 0) return "unknown_status";

  return "paid";
}

/**
 * Is this order actually paid AND safe to deliver? Thin wrapper over
 * describePaymentState(). `false` lumps together unpaid, cancelled, disputed
 * and unrecognised — call describePaymentState() to tell them apart.
 */
export function isOrderPaid(detail: OrderStatusFacts): boolean {
  return describePaymentState(detail) === "paid";
}

/**
 * Should an existing order's buyer lose access (orders.verified = false)?
 *
 * Only for CANCELLED: the money has gone back to the buyer, so /api/lookup
 * must stop serving passwords and Guard codes for it. Nothing used to revoke
 * anything, so a refunded order kept working forever (finding 2026-12-08).
 *
 * NOT for "disputed" (IN_CANCEL / TO_RETURN): those requests can still be
 * rejected, and cutting off a buyer whose return is then refused would be its
 * own complaint. An accepted request ends in CANCELLED, which revokes.
 */
export function shouldRevokeAccess(state: ShopeePaymentState): boolean {
  return state === "cancelled";
}
