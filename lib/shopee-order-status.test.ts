import { test } from "node:test";
import assert from "node:assert/strict";
import { describePaymentState, isOrderPaid } from "./shopee-order-status.ts";

const PAID_AT = 1_765_000_000;

test("READY_TO_SHIP with a pay_time is paid", () => {
  assert.equal(describePaymentState({ orderStatus: "READY_TO_SHIP", payTime: PAID_AT }), "paid");
});

test("IN_CANCEL is disputed, never paid — the buyer asked for their money back", () => {
  assert.equal(describePaymentState({ orderStatus: "IN_CANCEL", payTime: PAID_AT }), "disputed");
  assert.equal(isOrderPaid({ orderStatus: "IN_CANCEL", payTime: PAID_AT }), false);
});

test("TO_RETURN is disputed, never paid — a return/refund is open", () => {
  assert.equal(describePaymentState({ orderStatus: "TO_RETURN", payTime: PAID_AT }), "disputed");
  assert.equal(isOrderPaid({ orderStatus: "to_return ", payTime: PAID_AT }), false);
});

test("the other paid statuses are unchanged", () => {
  for (const s of ["PROCESSED", "SHIPPED", "COMPLETED", "RETRY_SHIP", "TO_CONFIRM_RECEIVE"]) {
    assert.equal(describePaymentState({ orderStatus: s, payTime: PAID_AT }), "paid", s);
  }
});

test("a paid status without pay_time is not trusted", () => {
  assert.equal(describePaymentState({ orderStatus: "READY_TO_SHIP", payTime: null }), "unknown_status");
});

test("unpaid, cancelled and unknown statuses keep their meaning", () => {
  assert.equal(describePaymentState({ orderStatus: "UNPAID", payTime: null }), "unpaid");
  assert.equal(describePaymentState({ orderStatus: "PENDING", payTime: null }), "unpaid");
  assert.equal(describePaymentState({ orderStatus: "CANCELLED", payTime: PAID_AT }), "cancelled");
  assert.equal(describePaymentState({ orderStatus: "INVOICE_PENDING", payTime: PAID_AT }), "unknown_status");
});

test("a cancelled (refunded) order loses access; a disputed one does not yet", async () => {
  const { shouldRevokeAccess } = await import("./shopee-order-status.ts");
  assert.equal(shouldRevokeAccess("cancelled"), true);
  assert.equal(shouldRevokeAccess("disputed"), false);
  assert.equal(shouldRevokeAccess("paid"), false);
  assert.equal(shouldRevokeAccess("unpaid"), false);
  assert.equal(shouldRevokeAccess("unknown_status"), false);
});
