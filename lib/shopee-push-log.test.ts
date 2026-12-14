import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_LOGGED_PUSH_BYTES,
  UNVERIFIED_PREFIX_CHARS,
  buildPushLogRow,
} from "./shopee-push-log.ts";

const PUSH = JSON.stringify({
  code: 3,
  shop_id: 123,
  data: { ordersn: "250903ABCDEFGH", status: "READY_TO_SHIP" },
});

test("a signed push is stored whole, as the reconciliation record", () => {
  const row = buildPushLogRow(PUSH, true);
  assert.deepEqual(row.raw_payload, JSON.parse(PUSH));
  assert.equal(row.ordersn, "250903ABCDEFGH");
  assert.equal(row.order_status, "READY_TO_SHIP");
  assert.equal(row.push_code, 3);
  assert.equal(row.shop_id, 123);
  assert.equal(row.signature_valid, true);
});

test("an unsigned request stores only its size and a short prefix", () => {
  const junk = JSON.stringify({ filler: "x".repeat(4_000_000) });
  const row = buildPushLogRow(junk, false);
  const stored = JSON.stringify(row.raw_payload);
  assert.ok(stored.length < UNVERIFIED_PREFIX_CHARS + 200, `stored ${stored.length} chars`);
  assert.equal((row.raw_payload as { bytes: number }).bytes, junk.length);
  assert.equal(row.signature_valid, false);
});

test("a small unsigned handshake is still recognisable from the prefix", () => {
  const row = buildPushLogRow(PUSH, false);
  assert.equal((row.raw_payload as { prefix: string }).prefix, PUSH);
  // The ordersn is still extracted, so the 401 path can log it.
  assert.equal(row.ordersn, "250903ABCDEFGH");
});

test("an oversized body is never stored whole, even if it claims to be signed", () => {
  const big = JSON.stringify({ data: { ordersn: "A" }, pad: "y".repeat(MAX_LOGGED_PUSH_BYTES) });
  const row = buildPushLogRow(big, true);
  assert.ok(JSON.stringify(row.raw_payload).length < UNVERIFIED_PREFIX_CHARS + 200);
});

test("text columns from the payload are truncated", () => {
  const body = JSON.stringify({ data: { ordersn: "Z".repeat(10_000), status: "S".repeat(10_000) } });
  const row = buildPushLogRow(body, false);
  assert.ok((row.ordersn ?? "").length <= 64);
  assert.ok((row.order_status ?? "").length <= 64);
});

test("an unparseable signed body is kept as text, exactly as before", () => {
  const row = buildPushLogRow("not json", true);
  assert.deepEqual(row.raw_payload, { unparsed: "not json" });
});
