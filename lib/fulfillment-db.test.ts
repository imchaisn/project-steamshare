import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTOMATED_ORDER_SOURCE, fulfillOrder, shouldSendReceiptNudge } from "./fulfillment.ts";
import { orderDeliveryFromLines } from "./order-delivery.ts";
import { FakeSupabase } from "./testing/fake-supabase.ts";

// fulfillOrder() against an in-memory stand-in for Supabase (lib/testing/
// fake-supabase.ts). Covers the 2026-12-08 findings on the write path:
//   1. orders row written but its game lines lost -> retries shipped an
//      order with no lines and no delivery;
//   3/4. a partial order looked complete to the nudge, follow-up and chat;
//   5. the allocation load count read unbounded, unpaged lists.

const ORDER_SN = "250903ABCDEFGH";

function fleet(opts: Parameters<typeof makeDb>[0] = {}) {
  return makeDb(opts);
}

function makeDb(options: ConstructorParameters<typeof FakeSupabase>[0] = {}) {
  const db = new FakeSupabase({
    unique: {
      orders: [{ columns: ["shopee_order_id"] }],
      order_games: [
        {
          columns: ["order_id", "shopee_item_id", "shopee_model_id"],
          where: (r) => r.shopee_item_id !== null && r.shopee_item_id !== undefined,
        },
      ],
    },
    ...options,
  });
  db.seed("games", [
    { id: "g-a", title: "Game A" },
    { id: "g-b", title: "Game B" },
    { id: "g-c", title: "Game C" },
  ]);
  db.seed("shopee_listings", [
    { item_id: 1, model_id: 0, game_id: "g-a" },
    { item_id: 2, model_id: 0, game_id: "g-b" },
    { item_id: 3, model_id: 0, game_id: "g-c" },
  ]);
  db.seed("steam_accounts", [
    { id: "acc-a", username: "user_a", status: "active", password_enc: null },
    { id: "acc-b", username: "user_b", status: "active", password_enc: null },
    { id: "acc-c", username: "user_c", status: "active", password_enc: null },
  ]);
  db.seed("account_games", [
    { id: "ag-a", account_id: "acc-a", game_id: "g-a", created_at: "2026-01-01T00:00:00Z" },
    { id: "ag-b", account_id: "acc-b", game_id: "g-b", created_at: "2026-01-01T00:00:00Z" },
    { id: "ag-c", account_id: "acc-c", game_id: "g-c", created_at: "2026-01-01T00:00:00Z" },
  ]);
  return db;
}

const ITEMS_ABC = [
  { itemId: 1, modelId: 0 },
  { itemId: 2, modelId: 0 },
  { itemId: 3, modelId: 0 },
];

// deps typed loosely on purpose: the fake implements only what fulfillOrder uses.
const deps = (db: FakeSupabase) => ({ supabase: db as unknown as never });

// ── Finding 1: order row without game lines ──────────────────────────────

test("a retry that finds an automated order with NO game lines writes them, instead of shipping nothing", async () => {
  const db = fleet();
  // The state a failed/killed first attempt leaves behind: the order row
  // (mirror = first game) and no order_games lines.
  db.seed("orders", [
    {
      id: "o-1",
      shopee_order_id: ORDER_SN,
      account_game_id: "ag-a",
      verified: true,
      source: AUTOMATED_ORDER_SOURCE,
      created_at: new Date().toISOString(),
      shipped_at: null,
    },
  ]);

  const r = await fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db));

  assert.equal(r.orderRowId, "o-1");
  assert.equal(r.games.length, 3, "every game the buyer paid for is now a line");
  assert.deepEqual(
    r.games.map((g) => g.gameTitle),
    ["Game A", "Game B", "Game C"],
  );
  assert.equal(db.rows("order_games").length, 3);
  // The first game keeps the account the mirror already pointed at.
  assert.equal(db.rows("order_games").find((l) => l.shopee_item_id === 1)?.account_game_id, "ag-a");
});

test("a hand-made order with no lines is left alone (the admin owns it)", async () => {
  const db = fleet();
  db.seed("orders", [
    { id: "o-m", shopee_order_id: ORDER_SN, account_game_id: "ag-a", verified: true, source: "manual" },
  ]);
  const r = await fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db));
  assert.equal(r.status, "already_exists");
  assert.equal(r.games.length, 0);
  assert.equal(db.rows("order_games").length, 0);
});

test("if the missing lines still cannot be written, it THROWS so the webhook NACKs and does not ship", async () => {
  const db = fleet({
    failWhen: ({ table, op }) =>
      table === "order_games" && op === "insert" ? { code: "08006", message: "connection failure" } : null,
  });
  db.seed("orders", [
    {
      id: "o-1",
      shopee_order_id: ORDER_SN,
      account_game_id: "ag-a",
      verified: true,
      source: AUTOMATED_ORDER_SOURCE,
      created_at: new Date().toISOString(),
    },
  ]);
  await assert.rejects(
    fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db)),
  );
});

function zeroLineOrder(db: FakeSupabase, extra: Record<string, unknown> = {}) {
  db.seed("orders", [
    {
      id: "o-1",
      shopee_order_id: ORDER_SN,
      account_game_id: "ag-a",
      verified: true,
      source: AUTOMATED_ORDER_SOURCE,
      created_at: new Date().toISOString(),
      shipped_at: null,
      ...extra,
    },
  ]);
}

test("an already-SHIPPED zero-line order is not repaired (ops may have served it by hand)", async () => {
  const db = fleet();
  zeroLineOrder(db, { shipped_at: new Date().toISOString() });
  const r = await fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db));
  assert.equal(r.status, "already_exists");
  assert.equal(r.games.length, 0);
  assert.equal(db.rows("order_games").length, 0, "no second set of credentials allocated");
});

test("a zero-line order older than the Shopee retry window is not repaired", async () => {
  const db = fleet();
  zeroLineOrder(db, { created_at: new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString() });
  const r = await fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db));
  assert.equal(r.status, "already_exists");
  assert.equal(db.rows("order_games").length, 0);
});

test("the repair keeps the mirror as line 1 even if its game left the mapping after payment", async () => {
  const db = fleet();
  db.tables.shopee_listings = db.rows("shopee_listings").filter((l) => l.game_id !== "g-a");
  zeroLineOrder(db);
  const r = await fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db));
  assert.equal(r.status, "created");
  const line1 = db.rows("order_games").find((l) => l.shopee_item_id === 1);
  assert.equal(line1?.account_game_id, "ag-a");
  assert.equal(db.rows("order_games").filter((l) => l.account_game_id === null).length, 0);
});

test("if nothing can be allocated on repair, it falls back to master (ACK + ship), not a NACK loop", async () => {
  const db = fleet();
  db.tables.shopee_listings = [];
  db.tables.steam_accounts = db.rows("steam_accounts").map((a) => ({ ...a, status: "recovering" }));
  zeroLineOrder(db);
  const r = await fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db));
  assert.equal(r.status, "already_exists");
  assert.equal(r.games.length, 0);
  assert.equal(db.rows("order_games").length, 0);
});

test("a push that loses the orders race while the winner's lines are not yet written NACKs instead of shipping empty", async () => {
  let first = true;
  const db: FakeSupabase = fleet({
    failWhen: ({ table, op }) => {
      if (table !== "orders" || op !== "upsert" || !first) return null;
      first = false;
      // The concurrent winner's orders row lands; its lines have not yet.
      zeroLineOrder(db);
      return null;
    },
  });
  await assert.rejects(
    fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db)),
    /concurrent push/,
  );
  assert.equal(db.rows("order_games").length, 0);
});

test("losing the line-insert race to a concurrent push is a success, not a NACK", async () => {
  let first = true;
  const db: FakeSupabase = fleet({
    failWhen: ({ table, op, rows }) => {
      if (table !== "order_games" || op !== "insert" || !first) return null;
      first = false;
      // A concurrent request writes the same lines first.
      db.seed("order_games", (rows ?? []).map((r) => ({ ...r })));
      return { code: "23505", message: "duplicate key value violates unique constraint" };
    },
  });
  const r = await fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db));
  assert.equal(r.games.length, 3);
  assert.equal(db.rows("order_games").length, 3);
});

// ── Findings 3/4: a short-delivered order must not look complete ────────

test("an unmapped item gets a placeholder line, so the order is never 'fully delivered'", async () => {
  const db = fleet();
  const r = await fulfillOrder(
    {
      orderSn: ORDER_SN,
      buyerUsername: null,
      items: [
        { itemId: 1, modelId: 0 },
        { itemId: 99, modelId: 0 }, // sold on Shopee, mapped to nothing
      ],
    },
    deps(db),
  );
  assert.equal(r.status, "partial");
  const lines = db.rows("order_games");
  assert.equal(lines.length, 2);
  const placeholder = lines.find((l) => l.shopee_item_id === 99);
  assert.ok(placeholder, "the unserved item is recorded");
  assert.equal(placeholder.account_game_id, null);

  // Game A delivered, the placeholder never: the order is NOT delivered, so
  // the follow-up and the chat AI hold back.
  const delivery = orderDeliveryFromLines(
    lines.map((l) => ({
      delivered_at: l.account_game_id ? "2026-12-08T00:00:00Z" : null,
      delivery_error: null,
    })),
  );
  assert.equal(delivery.deliveredAt, null);
});

test("a later push that delivers the one allocated game does not send the 'everything sent' nudge", async () => {
  const db = fleet();
  const first = await fulfillOrder(
    { orderSn: ORDER_SN, buyerUsername: null, items: [{ itemId: 1, modelId: 0 }, { itemId: 99, modelId: 0 }] },
    deps(db),
  );
  assert.equal(first.status, "partial");
  // Shopee retries / status push: already_exists. The shortfall is now stored.
  const again = await fulfillOrder(
    { orderSn: ORDER_SN, buyerUsername: null, items: [{ itemId: 1, modelId: 0 }, { itemId: 99, modelId: 0 }] },
    deps(db),
  );
  assert.equal(again.status, "already_exists");
  assert.equal(again.games.length, 2);
  // The retry delivers game A's message (its first send had failed).
  assert.equal(
    shouldSendReceiptNudge({ status: again.status, gameCount: again.games.length, justDelivered: 1 }),
    false,
  );
});

test("a game with no active account gets a placeholder line too", async () => {
  const db = fleet();
  db.rows("steam_accounts").find((a) => a.id === "acc-b")!.status = "banned";
  const r = await fulfillOrder(
    { orderSn: ORDER_SN, buyerUsername: null, items: [{ itemId: 1, modelId: 0 }, { itemId: 2, modelId: 0 }] },
    deps(db),
  );
  assert.equal(r.status, "partial");
  assert.deepEqual(r.unallocatedGameIds, ["g-b"]);
  const lines = db.rows("order_games");
  assert.equal(lines.length, 2);
  assert.equal(lines.find((l) => l.shopee_item_id === 2)?.account_game_id, null);
});

test("a fully served order writes no placeholders and stays 'created'", async () => {
  const db = fleet();
  const r = await fulfillOrder({ orderSn: ORDER_SN, buyerUsername: null, items: ITEMS_ABC }, deps(db));
  assert.equal(r.status, "created");
  assert.ok(db.rows("order_games").every((l) => l.account_game_id !== null));
});

// ── Finding 5: allocation load count must not truncate or explode ───────

test("the load count is complete past PostgREST's row cap and never sends a huge id list", async () => {
  const db = fleet({ maxRows: 1000 });
  // A second, newer account for game A.
  db.seed("steam_accounts", [{ id: "acc-a2", username: "user_a2", status: "active", password_enc: null }]);
  db.seed("account_games", [
    { id: "ag-a2", account_id: "acc-a2", game_id: "g-a", created_at: "2026-02-01T00:00:00Z" },
  ]);
  // 1000 old lines on UNVERIFIED orders fill the first page...
  for (let i = 0; i < 1000; i++) {
    db.seed("orders", [{ id: `u-${i}`, shopee_order_id: `U${i}`, verified: false, source: "manual" }]);
    db.seed("order_games", [{ order_id: `u-${i}`, account_game_id: "ag-a", shopee_item_id: null }]);
  }
  // ...and the 5 buyers that make ag-a FULL come after them.
  for (let i = 0; i < 5; i++) {
    db.seed("orders", [{ id: `v-${i}`, shopee_order_id: `V${i}`, verified: true, source: "manual" }]);
    db.seed("order_games", [{ order_id: `v-${i}`, account_game_id: "ag-a", shopee_item_id: null }]);
  }

  const r = await fulfillOrder(
    { orderSn: ORDER_SN, buyerUsername: null, items: [{ itemId: 1, modelId: 0 }] },
    deps(db),
  );
  assert.equal(r.status, "created");
  const line = db.rows("order_games").find((l) => l.order_id === r.orderRowId);
  assert.equal(line?.account_game_id, "ag-a2", "ag-a is at the cap of 5, so the waterfall moves on");

  const biggestIn = Math.max(...db.calls.flatMap((c) => c.inLists.map((l) => l.size)));
  assert.ok(biggestIn <= 200, `an .in() list of ${biggestIn} ids would blow the URL limit`);
});
