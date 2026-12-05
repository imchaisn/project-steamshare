import { test } from "node:test";
import assert from "node:assert/strict";
import { BOOST_SLOTS, pickItemsToBoost, type BoostCandidate } from "./shopee-boost.ts";

const HOUR = 3_600_000;
const L = (itemId: number, sale = 0, views = 0): BoostCandidate => ({ itemId, sale, views });
const catalogue = [L(1, 11, 63), L(2, 5, 70), L(3, 5, 3), L(4), L(5), L(6), L(7), L(8), L(9), L(10)];

test("never picks more than the free slots", () => {
  assert.equal(pickItemsToBoost(catalogue, [], 0).length, BOOST_SLOTS);
  assert.equal(pickItemsToBoost(catalogue, [4, 5], 0).length, BOOST_SLOTS - 2);
  assert.deepEqual(pickItemsToBoost(catalogue, [1, 2, 3, 4, 5], 0), []);
});

test("never re-picks a listing that is still cooling down", () => {
  const picked = pickItemsToBoost(catalogue, [1, 6], 0);
  assert.ok(!picked.includes(1) && !picked.includes(6));
});

test("the two best sellers always get a slot when free", () => {
  const picked = pickItemsToBoost(catalogue, [], 7 * HOUR);
  assert.deepEqual(picked.slice(0, 2), [1, 2]);
});

test("the remaining slots rotate through the catalogue every 4 hours", () => {
  const a = pickItemsToBoost(catalogue, [], 0).slice(2);
  const b = pickItemsToBoost(catalogue, [], 4 * HOUR).slice(2);
  assert.notDeepEqual(a, b);
  // Over enough windows, every listing gets a turn.
  const seen = new Set<number>();
  for (let w = 0; w < 10; w++) for (const id of pickItemsToBoost(catalogue, [], w * 4 * HOUR)) seen.add(id);
  assert.equal(seen.size, catalogue.length);
});

test("no duplicates, even with a tiny catalogue", () => {
  const picked = pickItemsToBoost([L(1, 3), L(2)], [], 0);
  assert.deepEqual([...picked].sort(), [1, 2]);
});
