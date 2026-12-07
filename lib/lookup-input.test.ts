import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLookupBody } from "./lookup-input.ts";

test("an orderId sent as an array is rejected, so it cannot dodge the per-order limit", () => {
  const r = parseLookupBody({ orderId: ["ABC123"], phase: "code", refresh: true });
  assert.equal(r.ok, false);
});

test("an orderId sent as a number or object is rejected", () => {
  assert.equal(parseLookupBody({ orderId: 123 }).ok, false);
  assert.equal(parseLookupBody({ orderId: { eq: "x" } }).ok, false);
});

test("username and gameId must be strings too", () => {
  assert.equal(parseLookupBody({ orderId: "A", username: ["u"] }).ok, false);
  assert.equal(parseLookupBody({ orderId: "A", gameId: 7 }).ok, false);
});

test("a normal body passes, trimmed, with its case kept for the DB match", () => {
  const r = parseLookupBody({ orderId: "  250903ABCDEFGH ", phase: "credentials" });
  assert.deepEqual(r, {
    ok: true,
    value: {
      orderId: "250903ABCDEFGH",
      phase: "credentials",
      refresh: false,
      username: undefined,
      gameId: undefined,
    },
  });
});

test("refresh is only true for a real boolean true", () => {
  const r = parseLookupBody({ orderId: "A", refresh: "true" });
  assert.ok(r.ok && r.value.refresh === false);
});

test("a missing or blank orderId parses, and is left for the route's 400", () => {
  const a = parseLookupBody({});
  const b = parseLookupBody({ orderId: "   " });
  assert.ok(a.ok && a.value.orderId === undefined);
  assert.ok(b.ok && b.value.orderId === undefined);
  assert.ok(a.ok && a.value.phase === "code");
});

test("a non-object body parses as empty", () => {
  const r = parseLookupBody(["orderId"]);
  assert.ok(r.ok && r.value.orderId === undefined);
});

// ── Forced-refresh cooldown (finding 2026-12-08) ─────────────────────────
// refresh:true always spends a supplier redemption, and a supplier order
// holds only ~5-6. A loop of refresh requests drained it in seconds.

test("a forced refresh is honoured when nothing was fetched for this order recently", async () => {
  const { shouldHonourRefresh, REFRESH_COOLDOWN_MS } = await import("./lookup-input.ts");
  assert.equal(shouldHonourRefresh(true, null, 1_000_000), true);
  assert.equal(shouldHonourRefresh(true, 1_000_000 - REFRESH_COOLDOWN_MS - 1, 1_000_000), true);
});

test("a forced refresh inside the cooldown is refused", async () => {
  const { shouldHonourRefresh } = await import("./lookup-input.ts");
  assert.equal(shouldHonourRefresh(true, 1_000_000 - 5_000, 1_000_000), false);
});

test("no refresh requested stays no refresh", async () => {
  const { shouldHonourRefresh } = await import("./lookup-input.ts");
  assert.equal(shouldHonourRefresh(false, null, 1_000_000), false);
});

test("the refresh cooldown is well under the code cache TTL, so a re-login is not served the old code", async () => {
  const { REFRESH_COOLDOWN_MS } = await import("./lookup-input.ts");
  assert.ok(REFRESH_COOLDOWN_MS <= 20_000);
  assert.ok(REFRESH_COOLDOWN_MS < 60_000 / 2);
});

test("a refused refresh says how many seconds to wait", async () => {
  const { refreshRetryAfterSeconds, REFRESH_COOLDOWN_MS } = await import("./lookup-input.ts");
  assert.equal(refreshRetryAfterSeconds(1_000_000, 1_000_000), Math.ceil(REFRESH_COOLDOWN_MS / 1000));
  assert.equal(refreshRetryAfterSeconds(1_000_000, 1_000_000 + REFRESH_COOLDOWN_MS + 5_000), 1);
});
