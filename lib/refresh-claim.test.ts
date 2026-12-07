import { test } from "node:test";
import assert from "node:assert/strict";
import { claimForcedRefresh, refreshBucketFor } from "./refresh-claim.ts";
import { REFRESH_COOLDOWN_MS } from "./lookup-input.ts";
import { FakeSupabase } from "./testing/fake-supabase.ts";

const TARGET = { site: "cyberspace", supplierOrderId: "SUPPLIER-ORDER-A" };

test("parallel forced refreshes on one supplier order: exactly one is honoured", async () => {
  const db = new FakeSupabase();
  const results = await Promise.all(Array.from({ length: 20 }, () => claimForcedRefresh(db, TARGET)));
  assert.equal(results.filter((r) => r.honour).length, 1);
  for (const r of results) if (!r.honour) assert.ok(r.retryAfterSeconds >= 1);
  // Losers clean up; only the winning claim row is left.
  assert.equal(db.rows("lookup_attempts").length, 1);
});

test("a second refresh inside the cooldown is refused with a wait time", async () => {
  const db = new FakeSupabase();
  assert.equal((await claimForcedRefresh(db, TARGET)).honour, true);
  const second = await claimForcedRefresh(db, TARGET);
  assert.equal(second.honour, false);
  if (!second.honour) assert.ok(second.retryAfterSeconds <= Math.ceil(REFRESH_COOLDOWN_MS / 1000));
});

test("the gate is per supplier order: a different supplier order is not blocked", async () => {
  const db = new FakeSupabase();
  assert.equal((await claimForcedRefresh(db, TARGET)).honour, true);
  assert.equal(
    (await claimForcedRefresh(db, { site: "cyberspace", supplierOrderId: "SUPPLIER-ORDER-B" })).honour,
    true,
  );
});

test("a real fetch on the supplier order moments ago refuses a refresh; an old one does not", async () => {
  const now = Date.now();
  const recent = new FakeSupabase().seed("supplier_code_log", [
    { supplier_site: "cyberspace", supplier_order_id: "SUPPLIER-ORDER-A", fetched_at: new Date(now - 3_000).toISOString() },
  ]);
  assert.equal((await claimForcedRefresh(recent, TARGET, now)).honour, false);

  const old = new FakeSupabase().seed("supplier_code_log", [
    {
      supplier_site: "cyberspace",
      supplier_order_id: "SUPPLIER-ORDER-A",
      fetched_at: new Date(now - REFRESH_COOLDOWN_MS - 5_000).toISOString(),
    },
  ]);
  assert.equal((await claimForcedRefresh(old, TARGET, now)).honour, true);
});

test("a database error honours the refresh (the behaviour before the gate)", async () => {
  const db = new FakeSupabase({ failWhen: () => ({ code: "XX000", message: "down" }) });
  assert.equal((await claimForcedRefresh(db, TARGET)).honour, true);
});

test("claim rows never look like a real IP bucket", () => {
  assert.match(refreshBucketFor("cyberspace", " ABC "), /^refresh:cyberspace:abc$/);
});
