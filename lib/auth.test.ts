import { test } from "node:test";
import assert from "node:assert/strict";
import { COOKIE_MAX_AGE, signSession, verifySession } from "./auth.ts";

const SECRET = "test-secret-not-real";

test("a fresh session cookie verifies", async () => {
  const v = await signSession(SECRET);
  assert.equal(await verifySession(v, SECRET), true);
});

test("a cookie signed with another secret is rejected", async () => {
  const v = await signSession("other-secret");
  assert.equal(await verifySession(v, SECRET), false);
});

test("a session older than the cookie's max age is rejected on the server", async () => {
  // Finding 2026-12-08: the 30-day Max-Age was only a browser hint, so a
  // copied cookie stayed valid forever.
  const issued = Date.now();
  const v = await signSession(SECRET, issued);
  const later = issued + COOKIE_MAX_AGE * 1000 + 60_000;
  assert.equal(await verifySession(v, SECRET, later), false);
  assert.equal(await verifySession(v, SECRET, issued + 1000), true);
});

test("a session timestamped in the future is rejected", async () => {
  const now = Date.now();
  const v = await signSession(SECRET, now + 24 * 3600_000);
  assert.equal(await verifySession(v, SECRET, now), false);
});

test("a malformed payload is rejected even if it were signed", async () => {
  assert.equal(await verifySession("v1.notanumber.abcd", SECRET), false);
  assert.equal(await verifySession("garbage", SECRET), false);
});

/* ── Known-device marker (review 2026-12-08) ── */
import { signKnownDevice, verifyKnownDevice, KNOWN_DEVICE_MAX_AGE } from "./auth.ts";

test("a known-device marker verifies, and is never accepted as a session", async () => {
  const kd = await signKnownDevice(SECRET);
  assert.equal(await verifyKnownDevice(kd, SECRET), true);
  assert.equal(await verifySession(kd, SECRET), false);
  const session = await signSession(SECRET);
  assert.equal(await verifyKnownDevice(session, SECRET), false);
});

test("a known-device marker from another secret, or too old, is rejected", async () => {
  assert.equal(await verifyKnownDevice(await signKnownDevice("other"), SECRET), false);
  const now = Date.now();
  const old = await signKnownDevice(SECRET, now - KNOWN_DEVICE_MAX_AGE * 1000 - 1000);
  assert.equal(await verifyKnownDevice(old, SECRET, now), false);
  assert.equal(await verifyKnownDevice("", SECRET), false);
});
