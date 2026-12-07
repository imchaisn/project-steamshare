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
