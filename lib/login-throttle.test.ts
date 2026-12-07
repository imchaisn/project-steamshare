import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LOGIN_MAX_FAILURES_GLOBAL,
  LOGIN_MAX_FAILURES_PER_IP,
  constantTimeEqual,
  loginBlocked,
  loginBucketFor,
} from "./login-throttle.ts";

test("an IP is blocked after its failure budget", () => {
  assert.equal(loginBlocked(LOGIN_MAX_FAILURES_PER_IP - 1, 0), false);
  assert.equal(loginBlocked(LOGIN_MAX_FAILURES_PER_IP, 0), true);
});

test("rotating IPs does not escape the global cap", () => {
  assert.equal(loginBlocked(0, LOGIN_MAX_FAILURES_GLOBAL), true);
});

test("login buckets never collide with buyer-lookup IP buckets", () => {
  assert.notEqual(loginBucketFor("1.2.3.4"), "1.2.3.4");
  assert.match(loginBucketFor("1.2.3.4"), /^login:/);
});

test("constantTimeEqual matches only identical strings", () => {
  assert.equal(constantTimeEqual("correct horse", "correct horse"), true);
  assert.equal(constantTimeEqual("correct horse", "correct hors"), false);
  assert.equal(constantTimeEqual("correct horse", "Correct horse"), false);
  assert.equal(constantTimeEqual("", "x"), false);
  assert.equal(constantTimeEqual("", ""), true);
});

/* ── Review 2026-12-08 ─────────────────────────────────────────────────── */

import {
  LOGIN_DEVICE_BUCKET,
  LOGIN_GLOBAL_BUCKET,
  LOGIN_MAX_FAILURES_DEVICE,
  __setLoginThrottleClientForTests,
  clearLoginReservation,
  ipBucketKey,
  loginBlockedReserved,
  reserveLoginAttempt,
} from "./login-throttle.ts";
import { FakeSupabase } from "./testing/fake-supabase.ts";

test("IPv6 addresses share one bucket per /64; IPv4 and mapped IPv4 stay per address", () => {
  assert.equal(ipBucketKey("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(ipBucketKey("2001:DB8:1:2:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(ipBucketKey("2001:0db8:0001:0002:0:0:0:9"), "2001:db8:1:2::/64");
  assert.equal(ipBucketKey("::1"), "0:0:0:0::/64");
  assert.equal(ipBucketKey("::ffff:1.2.3.4"), "1.2.3.4");
  assert.equal(ipBucketKey("1.2.3.4"), "1.2.3.4");
  assert.equal(ipBucketKey("unknown"), "unknown");
  assert.equal(ipBucketKey("not:an:ip:::x"), "not:an:ip:::x");
});

test("with its own row counted, the N+1th attempt from an IP is the first blocked", () => {
  assert.equal(loginBlockedReserved(LOGIN_MAX_FAILURES_PER_IP, 1, "untrusted"), null);
  assert.equal(loginBlockedReserved(LOGIN_MAX_FAILURES_PER_IP + 1, 1, "untrusted"), "ip");
});

test("an API_SECRET caller skips the shared cap but never the per-IP cap", () => {
  assert.equal(loginBlockedReserved(1, LOGIN_MAX_FAILURES_GLOBAL + 1, "untrusted"), "global");
  assert.equal(loginBlockedReserved(1, LOGIN_MAX_FAILURES_GLOBAL + 1, "api"), null);
  assert.equal(loginBlockedReserved(LOGIN_MAX_FAILURES_PER_IP + 1, 1, "api"), "ip");
});

test("a known-device caller is capped by its OWN small shared bucket, never unlimited", () => {
  // Its second count is the login:kd bucket, not login:*.
  assert.equal(loginBlockedReserved(1, LOGIN_MAX_FAILURES_DEVICE, "device"), null);
  assert.equal(loginBlockedReserved(1, LOGIN_MAX_FAILURES_DEVICE + 1, "device"), "global");
  assert.equal(loginBlockedReserved(LOGIN_MAX_FAILURES_PER_IP + 1, 1, "device"), "ip");
  assert.ok(LOGIN_MAX_FAILURES_DEVICE < LOGIN_MAX_FAILURES_GLOBAL);
});

test("a parallel burst from one IP gets at most the per-IP cap through", async () => {
  const db = new FakeSupabase();
  __setLoginThrottleClientForTests(db);
  try {
    const results = await Promise.all(
      Array.from({ length: 50 }, () => reserveLoginAttempt("9.9.9.9")),
    );
    const through = results.filter((r) => r.blocked === null).length;
    assert.ok(through <= LOGIN_MAX_FAILURES_PER_IP, `${through} got through`);
    // Blocked attempts leave no rows; the ones that got through stay as failures.
    assert.equal(db.rows("lookup_attempts").filter((r) => r.ip === "login:9.9.9.9").length, through);
  } finally {
    __setLoginThrottleClientForTests(null);
  }
});

test("a spray that fills the global bucket does not lock out a trusted owner", async () => {
  const db = new FakeSupabase();
  const now = new Date().toISOString();
  db.seed(
    "lookup_attempts",
    Array.from({ length: LOGIN_MAX_FAILURES_GLOBAL + 5 }, () => ({
      ip: LOGIN_GLOBAL_BUCKET,
      order_id: null,
      outcome: "failure",
      created_at: now,
    })),
  );
  __setLoginThrottleClientForTests(db);
  try {
    assert.equal((await reserveLoginAttempt("5.5.5.5")).blocked, "global");
    const owner = await reserveLoginAttempt("6.6.6.6", { tier: "device" });
    assert.equal(owner.blocked, null);
    // A correct password clears the owner's reservation rows.
    await clearLoginReservation(owner.reservedIds);
    assert.equal(db.rows("lookup_attempts").filter((r) => r.ip === "login:6.6.6.6").length, 0);
  } finally {
    __setLoginThrottleClientForTests(null);
  }
});

test("a stolen known-device marker replayed from rotating IPs gets bounded guesses only", async () => {
  const db = new FakeSupabase();
  __setLoginThrottleClientForTests(db);
  try {
    let through = 0;
    // One attempt per address: the per-IP cap never bites.
    for (let i = 0; i < LOGIN_MAX_FAILURES_DEVICE + 30; i++) {
      const r = await reserveLoginAttempt(`10.0.${Math.floor(i / 250)}.${i % 250}`, { tier: "device" });
      if (r.blocked === null) through += 1;
    }
    assert.equal(through, LOGIN_MAX_FAILURES_DEVICE);
    // Its failures do not fill the untrusted bucket, and vice versa.
    assert.equal(db.rows("lookup_attempts").filter((r) => r.ip === LOGIN_GLOBAL_BUCKET).length, 0);
    assert.equal(db.rows("lookup_attempts").filter((r) => r.ip === LOGIN_DEVICE_BUCKET).length, through);
  } finally {
    __setLoginThrottleClientForTests(null);
  }
});

test("a failure recorded without a reservation lands in the caller's own shared bucket", async () => {
  const { recordLoginFailure } = await import("./login-throttle.ts");
  const db = new FakeSupabase();
  __setLoginThrottleClientForTests(db);
  try {
    await recordLoginFailure("7.7.7.7", "device");
    await recordLoginFailure("7.7.7.8");
    assert.equal(db.rows("lookup_attempts").filter((r) => r.ip === LOGIN_DEVICE_BUCKET).length, 1);
    assert.equal(db.rows("lookup_attempts").filter((r) => r.ip === LOGIN_GLOBAL_BUCKET).length, 1);
  } finally {
    __setLoginThrottleClientForTests(null);
  }
});
