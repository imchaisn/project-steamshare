import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAuthRedirect,
  pickPrimaryShopRow,
  pickShopsToRefresh,
  REFRESH_WHEN_DAYS_LEFT,
} from "./shopee-shops.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-13T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const steamshare = { shop_id: 1001, authorized_at: "2026-09-05T08:00:00Z", refresh_token_expires_at: iso(NOW + 29 * DAY) };
const giftShop = { shop_id: 2002, authorized_at: "2026-12-20T08:00:00Z", refresh_token_expires_at: iso(NOW + 15 * DAY) };

test("no shop named: the shop authorized first wins, whatever order the rows come in", () => {
  assert.equal(pickPrimaryShopRow([giftShop, steamshare])?.shop_id, 1001);
  assert.equal(pickPrimaryShopRow([steamshare, giftShop])?.shop_id, 1001);
});

test("SHOPEE_PRIMARY_SHOP_ID overrides, and is ignored when not on file", () => {
  assert.equal(pickPrimaryShopRow([steamshare, giftShop], "2002")?.shop_id, 2002);
  assert.equal(pickPrimaryShopRow([steamshare, giftShop], "9999")?.shop_id, 1001);
  assert.equal(pickPrimaryShopRow([steamshare, giftShop], "junk")?.shop_id, 1001);
});

test("one shop or none behaves like before", () => {
  assert.equal(pickPrimaryShopRow([steamshare])?.shop_id, 1001);
  assert.equal(pickPrimaryShopRow([]), null);
});

test("cron refreshes only quiet shops, never a busy one", () => {
  const picked = pickShopsToRefresh([steamshare, giftShop], NOW).map((r) => r.shop_id);
  assert.deepEqual(picked, [2002]);
});

test("a dead refresh token is not refreshed (needs a new authorization)", () => {
  const dead = { ...giftShop, refresh_token_expires_at: iso(NOW - DAY) };
  assert.deepEqual(pickShopsToRefresh([dead], NOW), []);
});

test("a quiet shop is refreshed long before day 30", () => {
  assert.ok(REFRESH_WHEN_DAYS_LEFT >= 7 && REFRESH_WHEN_DAYS_LEFT < 30);
  const justUnder = { ...giftShop, refresh_token_expires_at: iso(NOW + REFRESH_WHEN_DAYS_LEFT * DAY - 1) };
  assert.equal(pickShopsToRefresh([justUnder], NOW).length, 1);
});

test("redirect from a shop login", () => {
  assert.deepEqual(parseAuthRedirect(new URLSearchParams("code=abc&shop_id=2002")), {
    kind: "shop",
    code: "abc",
    shopId: 2002,
  });
});

test("redirect from a main-account login (used to be a 400)", () => {
  assert.deepEqual(parseAuthRedirect(new URLSearchParams("code=abc&main_account_id=77")), {
    kind: "main",
    code: "abc",
    mainAccountId: 77,
  });
});

test("redirect with nothing usable is an error", () => {
  assert.equal(parseAuthRedirect(new URLSearchParams("shop_id=2002")).kind, "error");
  assert.equal(parseAuthRedirect(new URLSearchParams("code=abc")).kind, "error");
  assert.equal(parseAuthRedirect(new URLSearchParams("code=abc&shop_id=-1")).kind, "error");
});
