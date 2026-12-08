import { test } from "node:test";
import assert from "node:assert/strict";
import { orderDeliveryFromLines } from "./order-delivery.ts";

// FACT-V 2026-12-05: since 0014 the delivery latch lives on order_games, and
// orders.delivered_at is null on every order since 2026-09-07. Two readers
// still trusted it: the rating follow-up (never sent once) and the chat AI's
// order facts (told the model every delivered order was "not delivered yet").

test("an order with every game line delivered is delivered, at the LAST line's time", () => {
  const r = orderDeliveryFromLines([
    { delivered_at: "2026-12-02T15:48:10Z", delivery_error: null },
    { delivered_at: "2026-12-02T15:48:40Z", delivery_error: null },
  ]);
  assert.equal(r.deliveredAt, "2026-12-02T15:48:40Z");
  assert.equal(r.deliveryFailed, false);
});

test("a partly delivered order is NOT delivered — never ask that buyer for a rating", () => {
  const r = orderDeliveryFromLines([
    { delivered_at: "2026-12-02T15:48:10Z", delivery_error: null },
    { delivered_at: null, delivery_error: null },
  ]);
  assert.equal(r.deliveredAt, null);
  assert.equal(r.deliveryFailed, false);
});

test("a line that errored and never delivered marks the order failed", () => {
  const r = orderDeliveryFromLines([
    { delivered_at: "2026-12-02T15:48:10Z", delivery_error: null },
    { delivered_at: null, delivery_error: "no free account" },
  ]);
  assert.equal(r.deliveredAt, null);
  assert.equal(r.deliveryFailed, true);
});

test("an error that was later retried successfully is not a failure", () => {
  const r = orderDeliveryFromLines([{ delivered_at: "2026-12-02T15:48:10Z", delivery_error: "timeout" }]);
  assert.equal(r.deliveredAt, "2026-12-02T15:48:10Z");
  assert.equal(r.deliveryFailed, false);
});

test("an order with no game lines is unknown, not delivered", () => {
  const r = orderDeliveryFromLines([]);
  assert.equal(r.deliveredAt, null);
  assert.equal(r.deliveryFailed, false);
});

test("a placeholder line for an unserved item keeps the order undelivered", () => {
  // fulfillOrder writes one (account_game_id null, never delivered) per item
  // it could not serve, since 2026-12-08.
  const r = orderDeliveryFromLines([
    { delivered_at: "2026-12-02T15:48:10Z", delivery_error: null },
    { delivered_at: null, delivery_error: null },
  ]);
  assert.equal(r.deliveredAt, null);
});
