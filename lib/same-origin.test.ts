import { test } from "node:test";
import assert from "node:assert/strict";
import { isSameOriginRequest } from "./same-origin.ts";

const req = (headers: Record<string, string>) =>
  new Request("https://www.example.test/api/auth/logout", { method: "POST", headers });

test("a same-origin browser POST is allowed", () => {
  assert.equal(isSameOriginRequest(req({ "sec-fetch-site": "same-origin" })), true);
  assert.equal(isSameOriginRequest(req({ origin: "https://www.example.test", host: "www.example.test" })), true);
});

test("a cross-site browser POST is refused", () => {
  assert.equal(isSameOriginRequest(req({ "sec-fetch-site": "cross-site" })), false);
  assert.equal(isSameOriginRequest(req({ "sec-fetch-site": "same-site" })), false);
  assert.equal(isSameOriginRequest(req({ origin: "https://evil.test", host: "www.example.test" })), false);
  assert.equal(isSameOriginRequest(req({ origin: "null" })), false);
});

test("a non-browser request with no Origin or Sec-Fetch-Site is allowed", () => {
  assert.equal(isSameOriginRequest(req({})), true);
});
