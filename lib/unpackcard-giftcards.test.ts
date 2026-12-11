import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GIFT_COIN_FACES,
  GIFT_MAX_QUANTITY,
  buildGiftCardMessage,
  buildGiftCardReceiptNudgeMessage,
  buildRedeemLink,
  getGiftOrderStatus,
  isGiftCode,
  issueGiftCodes,
  splitGiftcardItems,
  voidGiftCodes,
  type GiftApiConfig,
} from "./unpackcard-giftcards.ts";

// Same coverage boundary as lib/fulfillment.test.ts: the pure, buyer-visible
// half and the client's decisions are tested here. The client is driven
// through an injected fetch, so no network is touched.

const ORDER_SN = "261211ABCDEFGH";
const CODE_A = "UNPK-ABCD-2345-WXYZ";
const CODE_B = "UNPK-7890-HJKM-NPQR";
const CODE_C = "UNPK-STVW-0123-4567";

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

// ── buildGiftCardMessage ─────────────────────────────────────────────────

test("one code: the approved demo text, character for character", () => {
  const message = buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 100, codes: [CODE_A] }] });
  assert.equal(
    message,
    [
      "[UnpackCard Gift Card]",
      "Order ID: 261211ABCDEFGH",
      "",
      "100-coin gift card",
      "Code: UNPK-ABCD-2345-WXYZ",
      "👉 Tap to add: https://www.unpackcard.com/redeem#code=UNPK-ABCD-2345-WXYZ&coins=100",
      "",
      "Sign in or sign up, then tap Add. Or type the code in Wallet → Top up → Gift cards.",
      "Log masuk atau daftar, kemudian tekan Add. Atau taip kod di Wallet → Top up → Gift cards.",
      "",
      "⚠️ Each code works once. Never share it: anyone with the code can use it.",
      "⚠️ Setiap kod sekali guna sahaja. Jangan kongsi kod ini.",
      "",
      "18+. Coins are for packs and the Shop on UnpackCard. They can't be cashed out.",
    ].join("\n"),
  );
});

test("quantity 3 gives 3 codes, each once as text and once inside its own link", () => {
  const codes = [CODE_A, CODE_B, CODE_C];
  const message = buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 250, codes }] });
  for (const code of codes) {
    assert.equal(occurrences(message, `Code: ${code}`), 1, `${code} must be listed once`);
    assert.equal(occurrences(message, code), 2, `${code} must appear exactly twice: text + link`);
    assert.ok(message.includes(`https://www.unpackcard.com/redeem#code=${code}&coins=250`));
  }
  assert.equal(occurrences(message, "Tap to add:"), 3);
  assert.ok(message.includes("Card 1: 250-coin gift card"));
  assert.ok(message.includes("Card 2: 250-coin gift card"));
  assert.ok(message.includes("Card 3: 250-coin gift card"));
});

test('"Card k:" appears only when the order holds more than one code', () => {
  const single = buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 50, codes: [CODE_A] }] });
  assert.doesNotMatch(single, /Card \d/);
  const two = buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 50, codes: [CODE_A, CODE_B] }] });
  assert.match(two, /Card 1:/);
  assert.match(two, /Card 2:/);
});

test('"Card k:" counts across lines, and each code carries its own face', () => {
  const message = buildGiftCardMessage({
    orderSn: ORDER_SN,
    lines: [
      { coins: 100, codes: [CODE_A] },
      { coins: 1000, codes: [CODE_B] },
    ],
  });
  assert.ok(message.includes("Card 1: 100-coin gift card"));
  assert.ok(message.includes("Card 2: 1,000-coin gift card"));
  assert.ok(message.includes(`redeem#code=${CODE_B}&coins=1000`), "the link carries the raw number");
});

test("carries the order id, both languages, the share warning and the 18+ line", () => {
  const message = buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 10, codes: [CODE_A] }] });
  assert.ok(message.includes(`Order ID: ${ORDER_SN}`));
  assert.ok(message.includes("Log masuk atau daftar"));
  assert.ok(message.includes("Setiap kod sekali guna sahaja. Jangan kongsi kod ini."));
  assert.ok(message.includes("Never share it: anyone with the code can use it."));
  assert.ok(message.includes("18+."));
  assert.ok(message.includes("They can't be cashed out."));
});

test('says "coins", never "UC", and offers no voucher or discount', () => {
  const message = buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 500, codes: [CODE_A, CODE_B] }] });
  assert.match(message, /coin/);
  assert.doesNotMatch(message, /\bUC\b/);
  assert.doesNotMatch(message, /voucher|discount|baucar|diskaun/i);
});

test("only ever links the www host", () => {
  const message = buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 10, codes: [CODE_A] }] });
  const hosts = [...message.matchAll(/https?:\/\/[^/\s]+/g)].map((m) => m[0]);
  assert.deepEqual([...new Set(hosts)], ["https://www.unpackcard.com"]);
});

test("refuses to build a message with no code, an unsafe code, a bad face or no order id", () => {
  assert.throws(() => buildGiftCardMessage({ orderSn: ORDER_SN, lines: [] }));
  assert.throws(() => buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 100, codes: [] }] }));
  assert.throws(() => buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 100, codes: ["UNPK AB&CD"] }] }));
  assert.throws(() => buildGiftCardMessage({ orderSn: ORDER_SN, lines: [{ coins: 99, codes: [CODE_A] }] }));
  assert.throws(() => buildGiftCardMessage({ orderSn: "  ", lines: [{ coins: 100, codes: [CODE_A] }] }));
});

test("buildRedeemLink puts the code after the # so it never reaches a server", () => {
  const link = buildRedeemLink(CODE_A, 100);
  assert.equal(link, "https://www.unpackcard.com/redeem#code=UNPK-ABCD-2345-WXYZ&coins=100");
  assert.equal(new URL(link).search, "");
  assert.equal(new URL(link).pathname, "/redeem");
});

// ── buildGiftCardReceiptNudgeMessage ─────────────────────────────────────

test("the nudge is the approved demo text, character for character", () => {
  assert.equal(
    buildGiftCardReceiptNudgeMessage({ orderSn: ORDER_SN }),
    [
      "[UnpackCard]",
      "Order ID: 261211ABCDEFGH",
      "",
      "✅ Everything for this order has been sent above.",
      "",
      'Once the coins show in your UnpackCard balance, please tap "Order Received" in Shopee and leave us a rating. It really helps 🙏',
      "",
      'Setelah syiling masuk ke baki UnpackCard anda, sila tekan "Pesanan Diterima" dan beri rating 🙏',
      "",
      "⚠️ Any issue? Message us here first, we'll sort it out.",
    ].join("\n"),
  );
});

test("the nudge waits for the coins to show, in both languages", () => {
  const message = buildGiftCardReceiptNudgeMessage({ orderSn: ORDER_SN });
  assert.match(message, /Once the coins show in your UnpackCard balance/);
  assert.match(message, /Setelah syiling masuk ke baki UnpackCard/);
  assert.match(message, /"Order Received"/);
  assert.match(message, /"Pesanan Diterima"/);
});

test("the nudge offers nothing for a rating: no star, voucher, discount, reward or coins-for-review", () => {
  const message = buildGiftCardReceiptNudgeMessage({ orderSn: ORDER_SN });
  assert.doesNotMatch(message, /⭐|star|bintang/i);
  assert.doesNotMatch(message, /voucher|discount|baucar|diskaun|reward|free|percuma|gift|hadiah/i);
  assert.doesNotMatch(message, /Shopee Coins|Syiling Shopee/i);
  assert.doesNotMatch(message, /\bUC\b/);
});

test("the nudge carries no code and takes no code", () => {
  const message = buildGiftCardReceiptNudgeMessage({ orderSn: ORDER_SN });
  assert.doesNotMatch(message, /UNPK-/);
  assert.throws(() => buildGiftCardReceiptNudgeMessage({ orderSn: "" }));
});

// ── splitGiftcardItems ───────────────────────────────────────────────────

const LISTINGS = new Map<string, number>([
  ["1001:0", 100],
  ["2002:11", 500],
  ["2002:12", 1000],
]);

test("splits gift cards from games, and keeps the rest in Shopee's order", () => {
  const items = [
    { itemId: 9, modelId: 0, quantity: 1 },
    { itemId: 1001, modelId: 0, quantity: 2 },
    { itemId: 8, modelId: 0, quantity: 1 },
  ];
  const split = splitGiftcardItems(items, LISTINGS);
  assert.deepEqual(split.rest, [items[0], items[2]]);
  assert.deepEqual(split.giftLines, [{ line: "1001:0", itemId: 1001, modelId: 0, coins: 100, quantity: 2 }]);
});

test("an exact (item, model) match wins; a no-variation row is the fallback", () => {
  const split = splitGiftcardItems(
    [
      { itemId: 2002, modelId: 12, quantity: 1 },
      { itemId: 1001, modelId: 77, quantity: 1 },
    ],
    LISTINGS,
  );
  assert.deepEqual(
    split.giftLines.map((l) => [l.line, l.coins]),
    [
      ["2002:12", 1000],
      ["1001:77", 100],
    ],
  );
  assert.equal(split.rest.length, 0);
});

test("a variation of a multi-model listing that is not mapped is NOT a gift card", () => {
  const split = splitGiftcardItems([{ itemId: 2002, modelId: 99, quantity: 1 }], LISTINGS);
  assert.equal(split.giftLines.length, 0);
  assert.equal(split.rest.length, 1);
});

test("an order with no gift cards comes back untouched", () => {
  const items = [{ itemId: 5, modelId: 0, quantity: 1 }];
  const split = splitGiftcardItems(items, LISTINGS);
  assert.deepEqual(split.rest, items);
  assert.deepEqual(split.giftLines, []);
});

test("a missing quantity is issued as 1 and reported, never dropped", () => {
  const split = splitGiftcardItems([{ itemId: 1001, modelId: 0, quantity: null }], LISTINGS);
  assert.equal(split.giftLines[0].quantity, 1);
  assert.deepEqual(split.assumedQuantity.map((l) => l.line), ["1001:0"]);
});

test("the same listing twice is one line with the quantities added", () => {
  const split = splitGiftcardItems(
    [
      { itemId: 1001, modelId: 0, quantity: 2 },
      { itemId: 1001, modelId: 0, quantity: 3 },
    ],
    LISTINGS,
  );
  assert.equal(split.giftLines.length, 1);
  assert.equal(split.giftLines[0].quantity, 5);
});

test(`a quantity over ${GIFT_MAX_QUANTITY} is reported as invalid, not silently capped`, () => {
  const split = splitGiftcardItems([{ itemId: 1001, modelId: 0, quantity: GIFT_MAX_QUANTITY + 1 }], LISTINGS);
  assert.equal(split.invalid.length, 1);
  assert.match(split.invalid[0].reason, /limit/);
});

// ── the three lists of faces agree ───────────────────────────────────────

test("the coin faces here match migration 0017 and the seed script", () => {
  const migration = readFileSync(new URL("../supabase/migrations/0017_unpackcard_giftcards.sql", import.meta.url), "utf8");
  const seed = readFileSync(new URL("../scripts/seed-giftcard-listings.mjs", import.meta.url), "utf8");
  const listIn = (text: string) => {
    const m = text.match(/\[\s*10,\s*25,\s*50,\s*100,\s*250,\s*500,\s*1000,\s*2000\s*\]|\(\s*10,\s*25,\s*50,\s*100,\s*250,\s*500,\s*1000,\s*2000\s*\)/);
    return m !== null;
  };
  assert.deepEqual([...GIFT_COIN_FACES], [10, 25, 50, 100, 250, 500, 1000, 2000]);
  assert.ok(listIn(migration), "migration 0017 lists a different set of faces");
  assert.ok(listIn(seed), "scripts/seed-giftcard-listings.mjs lists a different set of faces");
});

test("isGiftCode accepts the contract's format and nothing looser", () => {
  assert.ok(isGiftCode(CODE_A));
  assert.ok(!isGiftCode("UNPK-ABCD-2345-WXYI"), "I is not in the alphabet");
  assert.ok(!isGiftCode("unpk-abcd-2345-wxyz"));
  assert.ok(!isGiftCode("UNPK-ABCD-2345"));
  assert.ok(!isGiftCode(`${CODE_A} `));
});

// ── The client, through an injected fetch ────────────────────────────────

const KEY = "test-seller-key-NOT-REAL-0123456789";

interface Seen {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (seen: Seen) => Response | Promise<Response>): { config: GiftApiConfig; calls: Seen[] } {
  const calls: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const seen = { url: String(input), init: init ?? {} };
    calls.push(seen);
    return respond(seen);
  }) as typeof fetch;
  return { config: { baseUrl: "https://www.unpackcard.com/", sellerKey: KEY, fetchFn, timeoutMs: 200 }, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("issue: posts to the contract's URL with the bearer key and the exact body", async () => {
  const { config, calls } = fakeFetch(() => json(200, { codes: [CODE_A, CODE_B], coins: 100, created: true }));
  const result = await issueGiftCodes({ order: ORDER_SN, line: "1001:0", coins: 100, quantity: 2 }, config);
  assert.ok(result.ok);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://www.unpackcard.com/api/giftcodes/issue");
  assert.equal(calls[0].init.method, "POST");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, `Bearer ${KEY}`);
  assert.equal(headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { order: ORDER_SN, line: "1001:0", coins: 100, quantity: 2 });
  assert.equal(calls[0].init.redirect, "manual");
  if (result.ok) {
    assert.deepEqual(result.codes, [CODE_A, CODE_B]);
    assert.equal(result.created, true);
  }
});

test("issue: a repeat call (created=false) is still a success with the same codes", async () => {
  const { config } = fakeFetch(() => json(200, { codes: [CODE_A], coins: 50, created: false }));
  const result = await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, config);
  assert.ok(result.ok && result.created === false && result.codes[0] === CODE_A);
});

test("issue: answers that are PROVEN failures (not ambiguous) and cannot be retried into success", async () => {
  const cases: Array<[number, string, string]> = [
    [401, "bad_key", "unauthorized"],
    [400, "bad_request", "bad_request"],
    [409, "conflict", "conflict"],
  ];
  for (const [status, error, kind] of cases) {
    const { config } = fakeFetch(() => json(status, { error }));
    const result = await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, config);
    assert.ok(!result.ok);
    if (!result.ok) {
      assert.equal(result.kind, kind);
      assert.equal(result.status, status);
      assert.equal(result.ambiguous, false, `${status} is an answer, not a maybe`);
      assert.equal(result.retryable, false, `${status} cannot be fixed by asking again`);
    }
  }
});

test("issue: 503 not_configured is proven-not-done but worth retrying; a bare 503 is ambiguous", async () => {
  const a = await issueGiftCodes(
    { order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 },
    fakeFetch(() => json(503, { error: "not_configured" })).config,
  );
  assert.ok(!a.ok && a.kind === "not_configured" && !a.ambiguous && a.retryable);
  const b = await issueGiftCodes(
    { order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 },
    fakeFetch(() => new Response("<html>gateway</html>", { status: 503 })).config,
  );
  assert.ok(!b.ok && b.kind === "unavailable" && b.ambiguous && b.retryable);
});

test("issue: a 5xx is ambiguous and retryable", async () => {
  const result = await issueGiftCodes(
    { order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 },
    fakeFetch(() => json(500, { error: "unavailable" })).config,
  );
  assert.ok(!result.ok && result.kind === "unavailable" && result.ambiguous && result.retryable);
});

test("issue: a dropped connection and a timeout are both ambiguous and retryable", async () => {
  const dropped = await issueGiftCodes(
    { order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 },
    fakeFetch(() => {
      throw new TypeError("fetch failed");
    }).config,
  );
  assert.ok(!dropped.ok && dropped.kind === "network" && dropped.ambiguous && dropped.retryable);

  const slow = fakeFetch(
    (seen) =>
      new Promise<Response>((_, reject) => {
        (seen.init.signal as AbortSignal).addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  );
  const timedOut = await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, slow.config);
  assert.ok(!timedOut.ok && timedOut.kind === "timeout" && timedOut.ambiguous && timedOut.retryable);
});

test("issue: no key configured means nothing is sent", async () => {
  const { config, calls } = fakeFetch(() => json(200, {}));
  const result = await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, { ...config, sellerKey: "" });
  assert.ok(!result.ok && result.kind === "no_key" && !result.ambiguous);
  assert.equal(calls.length, 0);
});

test("issue: a redirect is a failure, not something to follow with the key", async () => {
  const { config } = fakeFetch(() => new Response(null, { status: 308, headers: { location: "https://elsewhere.example/" } }));
  const result = await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, config);
  assert.ok(!result.ok && result.kind === "redirect" && !result.retryable);
});

test("issue: a 200 that does not match the contract is malformed, never delivered", async () => {
  const bad: unknown[] = [
    { codes: [CODE_A], coins: 50, created: true }, // asked for 2
    { codes: [CODE_A, CODE_A], coins: 50, created: true }, // duplicates
    { codes: [CODE_A, "UNPK-NOPE"], coins: 50, created: true }, // malformed code
    { codes: [CODE_A, CODE_B], coins: 100, created: true }, // wrong face
    { codes: [CODE_A, CODE_B], coins: 50 }, // no `created`
    { codes: "UNPK-ABCD-2345-WXYZ", coins: 50, created: true },
  ];
  for (const body of bad) {
    const result = await issueGiftCodes(
      { order: ORDER_SN, line: "1:0", coins: 50, quantity: 2 },
      fakeFetch(() => json(200, body)).config,
    );
    assert.ok(!result.ok && result.kind === "malformed" && result.ambiguous, JSON.stringify(body));
  }
});

test("no failure detail ever contains a code or the seller key, even if the server echoes them", async () => {
  const hostile = { error: `bad ${CODE_A} ${KEY}`, codes: [CODE_A], key: KEY };
  const failures = [
    await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, fakeFetch(() => json(401, hostile)).config),
    await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, fakeFetch(() => json(409, hostile)).config),
    await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, fakeFetch(() => json(500, hostile)).config),
    await issueGiftCodes({ order: ORDER_SN, line: "1:0", coins: 50, quantity: 1 }, fakeFetch(() => json(200, { ...hostile, coins: 50 })).config),
    await voidGiftCodes({ order: ORDER_SN }, fakeFetch(() => json(500, hostile)).config),
    await getGiftOrderStatus(ORDER_SN, fakeFetch(() => json(200, hostile)).config),
  ];
  for (const f of failures) {
    assert.ok(!f.ok);
    if (!f.ok) {
      assert.ok(!f.detail.includes("UNPK-"), f.detail);
      assert.ok(!f.detail.includes(KEY), f.detail);
    }
  }
});

test("void: posts to the contract's URL and parses the redeemed evidence", async () => {
  const redeemed = [
    { line: "1001:0", unit: 0, last4: "WXYZ", coins: 100, redeemedAt: "2026-12-11T09:00:00Z", player: "hafizpulls" },
  ];
  const { config, calls } = fakeFetch(() => json(200, { voided: 2, redeemed }));
  const result = await voidGiftCodes({ order: ORDER_SN, reason: "x".repeat(300) }, config);
  assert.equal(calls[0].url, "https://www.unpackcard.com/api/giftcodes/void");
  const sent = JSON.parse(String(calls[0].init.body));
  assert.equal(sent.order, ORDER_SN);
  assert.equal(sent.reason.length, 120, "reason is capped at the contract's 120");
  assert.ok(!("line" in sent), "line is omitted when not given");
  assert.ok(result.ok);
  if (result.ok) {
    assert.equal(result.voided, 2);
    assert.deepEqual(result.redeemed, redeemed);
  }
});

test("void: a body that does not match the contract is malformed", async () => {
  const result = await voidGiftCodes({ order: ORDER_SN }, fakeFetch(() => json(200, { voided: "2" })).config);
  assert.ok(!result.ok && result.kind === "malformed");
});

test("order status: posts to the contract's URL and parses per-code status", async () => {
  const codes = [
    { line: "1001:0", unit: 0, last4: "WXYZ", coins: 100, status: "redeemed", redeemedAt: "2026-12-11T09:00:00Z", player: "mei_tcg" },
    { line: "1001:0", unit: 1, last4: "NPQR", coins: 100, status: "unused", redeemedAt: null, player: null },
  ];
  const { config, calls } = fakeFetch(() => json(200, { codes }));
  const result = await getGiftOrderStatus(ORDER_SN, config);
  assert.equal(calls[0].url, "https://www.unpackcard.com/api/giftcodes/order");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { order: ORDER_SN });
  assert.ok(result.ok);
  if (result.ok) assert.deepEqual(result.codes, codes);
});

test("order status: an unknown status value is malformed, not passed through", async () => {
  const codes = [{ line: "1:0", unit: 0, last4: "WXYZ", coins: 10, status: "stolen", redeemedAt: null, player: null }];
  const result = await getGiftOrderStatus(ORDER_SN, fakeFetch(() => json(200, { codes })).config);
  assert.ok(!result.ok && result.kind === "malformed");
});

test("the base URL defaults to the www host and tolerates a trailing slash", async () => {
  const seen: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return json(200, { codes: [] });
  }) as typeof fetch;
  await getGiftOrderStatus(ORDER_SN, { sellerKey: KEY, fetchFn, baseUrl: "https://www.unpackcard.com///" });
  assert.equal(seen[0], "https://www.unpackcard.com/api/giftcodes/order");
});
