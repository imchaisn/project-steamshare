import { test } from "node:test";
import assert from "node:assert/strict";
import { ordersToAsk, reviewedOrderSns } from "./shopee-reviews.ts";

// ── reviewedOrderSns ──────────────────────────────────────────────────────

test("collects the order id of every review", () => {
  const set = reviewedOrderSns([
    { order_sn: "A1", rating_star: 5 },
    { order_sn: "B2", rating_star: 3 },
  ]);
  assert.deepEqual([...set].sort(), ["A1", "B2"]);
});

test("ignores reviews with no usable order id", () => {
  const set = reviewedOrderSns([{ order_sn: "" }, { order_sn: "  " }, {}, { order_sn: "C3" }]);
  assert.deepEqual([...set], ["C3"]);
});

// ── ordersToAsk ───────────────────────────────────────────────────────────

const rows = [
  { shopee_order_id: "RATED", itemIds: [11] },
  { shopee_order_id: "NOT_RATED", itemIds: [11] },
  { shopee_order_id: "UNCHECKED", itemIds: [22] },
  { shopee_order_id: "MIXED", itemIds: [11, 22] },
];

test("drops an order the buyer has already reviewed", () => {
  // The point of the whole change: a buyer who already rated is never asked again.
  const { ask, alreadyReviewed } = ordersToAsk(rows, new Set(["RATED"]), new Set());
  assert.ok(!ask.some((r) => r.shopee_order_id === "RATED"));
  assert.deepEqual(alreadyReviewed.map((r) => r.shopee_order_id), ["RATED"]);
});

test("keeps an order with no review when its items were checked", () => {
  const { ask } = ordersToAsk(rows, new Set(["RATED"]), new Set());
  assert.ok(ask.some((r) => r.shopee_order_id === "NOT_RATED"));
});

test("holds back an order whose reviews could not be checked", () => {
  // Fail safe: if the review lookup failed for any item on the order, we cannot
  // know the buyer has not rated, so the order waits for a later run rather than
  // risking a second ask.
  const { ask, unchecked } = ordersToAsk(rows, new Set(), new Set([22]));
  assert.deepEqual(unchecked.map((r) => r.shopee_order_id).sort(), ["MIXED", "UNCHECKED"]);
  assert.ok(!ask.some((r) => r.shopee_order_id === "UNCHECKED" || r.shopee_order_id === "MIXED"));
});

test("a review wins over a failed lookup — the order is simply done", () => {
  const { alreadyReviewed, unchecked } = ordersToAsk(
    [{ shopee_order_id: "MIXED", itemIds: [11, 22] }],
    new Set(["MIXED"]),
    new Set([22]),
  );
  assert.equal(alreadyReviewed.length, 1);
  assert.equal(unchecked.length, 0);
});

test("holds back an order with no known item (nothing to check against)", () => {
  const { ask, unchecked } = ordersToAsk([{ shopee_order_id: "NOITEM", itemIds: [] }], new Set(), new Set());
  assert.equal(ask.length, 0);
  assert.equal(unchecked.length, 1);
});
