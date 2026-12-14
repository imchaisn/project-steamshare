import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { createHmac } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FakeSupabase } from "../testing/fake-supabase.ts";
import { MAX_LOGGED_PUSH_BYTES, UNVERIFIED_PREFIX_CHARS } from "../shopee-push-log.ts";

/**
 * Integration tests for app/api/webhooks/shopee/route.ts — the real POST
 * handler, called with a constructed Request.
 *
 * ── HOW THE ROUTE IS LOADED WITHOUT A PRODUCTION SEAM ────────────────────
 * The route has no dependency-injection seam: it calls createAdminClient()
 * from "@/utils/supabase/admin" directly, and every lib it uses imports
 * through the `@/` tsconfig alias, which bare `node --test` cannot resolve.
 * Production code is not changed for this. Instead an in-thread module
 * resolve hook (node:module registerHooks, Node >= 22.15) is installed below,
 * BEFORE the route is dynamically imported:
 *   - "@/utils/supabase/admin" resolves to a tiny data: module whose
 *     createAdminClient() returns the FakeSupabase the current test installed;
 *   - every other "@/x" resolves to <repo>/x.ts;
 *   - "next/server" resolves to next/server.js (no exports map in `next`).
 * Everything else — signature check, push log, get_order_detail parsing,
 * fulfillOrder, the delivery latch, the chat client, ship_order — is the real
 * code. Only the network (global fetch) and the database are fakes.
 *
 * NO LIVE CALLS: `npm test` loads .env.local, which may hold real keys. Every
 * variable the route reads is overwritten below with a test value before the
 * route is imported, and the fetch stub answers only the three Shopee paths
 * this route uses on the sandbox host — anything else is recorded and fails
 * the test.
 */

/* ------------------------------------------------------------------------ */
/* Test constants (none of these are real secrets or real order ids)         */
/* ------------------------------------------------------------------------ */

const PUSH_KEY = "test-push-partner-key-not-a-real-secret";
const API_KEY = "test-api-partner-key-not-a-real-secret";
const CALLBACK_URL = "https://webhook.example.test/api/webhooks/shopee";
const SHOP_ID = 424242;
const BUYER_USER_ID = 777001;
const SHOPEE_HOST = "https://openplatform.sandbox.test-stable.shopee.sg";
const PAY_TIME = 1_765_000_000;

const PATH_ORDER_DETAIL = "/api/v2/order/get_order_detail";
const PATH_SEND = "/api/v2/sellerchat/send_message";
const PATH_SHIP = "/api/v2/logistics/ship_order";

/* ------------------------------------------------------------------------ */
/* Environment — overwrite anything .env.local may have loaded               */
/* ------------------------------------------------------------------------ */

Object.assign(process.env, {
  SHOPEE_PUSH_PARTNER_KEY: PUSH_KEY,
  SHOPEE_PARTNER_KEY: API_KEY,
  SHOPEE_PARTNER_ID: "100001",
  SHOPEE_ENV: "sandbox",
  SHOPEE_PUSH_CALLBACK_URL: CALLBACK_URL,
  SHOPEE_AUTO_FULFILL: "true",
  SHOPEE_AUTO_SHIP: "true",
  // Off by default so "one chat send" means exactly one; turned on per test.
  SHOPEE_RECEIPT_NUDGE: "false",
  // Gift cards (master, 2026-12-13) stay off: these tests drive the game path,
  // and an owner's .env.local with SHOPEE_GIFTCARDS=true would add Supabase
  // calls to giftcard_listings that the fake does not expect.
  SHOPEE_GIFTCARDS: "false",
  ACCOUNTS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  NEXT_PUBLIC_SUPABASE_URL: "http://supabase.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-not-a-real-secret",
});
for (const name of [
  "SHOPEE_SHOP_ID",
  "SHOPEE_PRIMARY_SHOP_ID",
  "SHOPEE_AUTH_HOST",
  "SHOPEE_SELLERCHAT_SEND_PATH",
  "SHOPEE_SELLERCHAT_RECIPIENT_PATH",
  "SHOPEE_SELLERCHAT_ORDER_MESSAGE_TYPE",
  "SHOPEE_SELLERCHAT_ORDER_SN_FIELD",
]) {
  delete process.env[name];
}

/* ------------------------------------------------------------------------ */
/* Module resolution hook (see the docblock at the top)                      */
/* ------------------------------------------------------------------------ */

const DB_SLOT = "__shopeeWebhookRouteTestDb";
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const FAKE_ADMIN_MODULE =
  "data:text/javascript," +
  encodeURIComponent(
    `export function createAdminClient() {
       const db = globalThis[${JSON.stringify(DB_SLOT)}];
       if (!db) throw new Error("webhook-shopee.test: no fake database installed");
       return db;
     }`,
  );

type ResolveResult = { url: string; shortCircuit?: boolean; format?: string };
type RegisterHooks = (hooks: {
  resolve: (
    specifier: string,
    context: unknown,
    nextResolve: (specifier: string, context?: unknown) => ResolveResult,
  ) => ResolveResult;
}) => unknown;

const registerHooks = (nodeModule as unknown as { registerHooks?: RegisterHooks }).registerHooks;
if (typeof registerHooks !== "function") {
  throw new Error("webhook-shopee.test needs node:module registerHooks (Node >= 22.15)");
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/utils/supabase/admin") {
      return { url: FAKE_ADMIN_MODULE, shortCircuit: true };
    }
    // `next` ships no exports map, so ESM needs the file name spelled out.
    if (specifier === "next/server") {
      return nextResolve("next/server.js", context);
    }
    if (specifier.startsWith("@/")) {
      const base = REPO_ROOT + specifier.slice(2);
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) {
        if (isFile(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

/* ------------------------------------------------------------------------ */
/* Network stub                                                              */
/* ------------------------------------------------------------------------ */

type RawItem = { item_id: number; model_id?: number; item_name?: string };
type OrderFacts = {
  order_status: string;
  pay_time?: number | null;
  buyer_username?: string;
  buyer_user_id?: number;
  item_list: RawItem[];
};

interface NetState {
  orders: Map<string, OrderFacts>;
  orderDetailCalls: string[];
  sends: Array<{ to_id: unknown; message_type: unknown; text: string }>;
  ships: Array<{ order_sn: string }>;
  /** Queued outcomes for the next send_message / ship_order calls; empty = success. */
  sendFailures: Array<"proven" | "ambiguous">;
  shipFailures: Array<"proven" | "ambiguous">;
  unexpected: string[];
}

let net: NetState;

function freshNet(): NetState {
  return {
    orders: new Map(),
    orderDetailCalls: [],
    sends: [],
    ships: [],
    sendFailures: [],
    shipFailures: [],
    unexpected: [],
  };
}

const realFetch = globalThis.fetch;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const where = `${url.origin}${url.pathname}`;
  if (url.origin !== SHOPEE_HOST) {
    net.unexpected.push(where);
    throw new Error(`webhook-shopee.test: unexpected network call to ${where}`);
  }
  if (url.pathname === PATH_ORDER_DETAIL) {
    const sn = url.searchParams.get("order_sn_list") ?? "";
    net.orderDetailCalls.push(sn);
    const facts = net.orders.get(sn);
    return json({
      request_id: "req-detail",
      error: "",
      message: "",
      response: {
        order_list: facts
          ? [
              {
                order_sn: sn,
                order_status: facts.order_status,
                pay_time: facts.pay_time === undefined ? PAY_TIME : facts.pay_time,
                buyer_username: facts.buyer_username ?? "test_buyer",
                buyer_user_id: facts.buyer_user_id ?? BUYER_USER_ID,
                item_list: facts.item_list,
              },
            ]
          : [],
      },
    });
  }
  if (url.pathname === PATH_SEND) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      to_id?: unknown;
      message_type?: unknown;
      content?: { text?: string };
    };
    net.sends.push({ to_id: body.to_id, message_type: body.message_type, text: body.content?.text ?? "" });
    const failure = net.sendFailures.shift();
    // Shopee's convention: a deterministic rejection is HTTP 200 + `error`
    // (proven not sent); a 5xx may have landed (ambiguous).
    if (failure === "proven") return json({ request_id: "req-send", error: "error_param", message: "test rejection" });
    if (failure === "ambiguous") return json({ error: "" }, 502);
    return json({ request_id: "req-send", error: "", response: { message_id: `m-${net.sends.length}` } });
  }
  if (url.pathname === PATH_SHIP) {
    const body = JSON.parse(String(init?.body ?? "{}")) as { order_sn: string };
    net.ships.push({ order_sn: body.order_sn });
    const failure = net.shipFailures.shift();
    if (failure === "proven") return json({ request_id: "req-ship", error: "logistics.test_rejection", message: "no" });
    if (failure === "ambiguous") return json({ error: "" }, 502);
    return json({ request_id: "req-ship", error: "", response: {} });
  }
  net.unexpected.push(where);
  throw new Error(`webhook-shopee.test: unexpected Shopee path ${where}`);
}

/* ------------------------------------------------------------------------ */
/* Load the route (after env, hook and fetch are in place)                   */
/* ------------------------------------------------------------------------ */

net = freshNet();
globalThis.fetch = fakeFetch as typeof fetch;

const { encrypt } = await import("../encryption.ts");
const { AUTOMATED_ORDER_SOURCE } = await import("../fulfillment.ts");
const { POST } = await import("../../app/api/webhooks/shopee/route.ts");

/* ------------------------------------------------------------------------ */
/* Fake database                                                             */
/* ------------------------------------------------------------------------ */

type Row = Record<string, unknown>;

/**
 * Postgres fills unset columns with their defaults (NULL, or 0 for the
 * attempt counters — migrations 0008 / 0010 / 0014); the shared fake stores
 * only the keys that were written, so an un-delivered line would read
 * `delivered_at: undefined`. The route compares `delivered_at !== null`, so
 * without defaults every fresh line would look already delivered. Applied
 * lazily on every table read, which is before any filter runs.
 */
const COLUMN_DEFAULTS: Record<string, Row> = {
  orders: {
    delivered_at: null,
    delivery_error: null,
    delivery_attempts: 0,
    shipped_at: null,
    ship_error: null,
    ship_attempts: 0,
  },
  order_games: { delivered_at: null, delivery_error: null, delivery_attempts: 0 },
};

class FakeSupabaseWithDefaults extends FakeSupabase {
  rows(table: string): Row[] {
    const rows = super.rows(table);
    const defaults = COLUMN_DEFAULTS[table];
    if (defaults) {
      for (const row of rows) {
        for (const [column, value] of Object.entries(defaults)) {
          if (!(column in row)) row[column] = value;
        }
      }
    }
    return rows;
  }
}

let db: FakeSupabase;

async function makeDb(): Promise<FakeSupabase> {
  const d = new FakeSupabaseWithDefaults({
    unique: {
      orders: [{ columns: ["shopee_order_id"] }],
      order_games: [
        {
          columns: ["order_id", "shopee_item_id", "shopee_model_id"],
          where: (r) => r.shopee_item_id !== null && r.shopee_item_id !== undefined,
        },
      ],
    },
  });
  // A valid, far-from-expiry shop token, so no refresh (and no token call).
  const farFuture = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  d.seed("shopee_auth", [
    {
      shop_id: SHOP_ID,
      access_token_enc: await encrypt("test-access-token"),
      refresh_token_enc: await encrypt("test-refresh-token"),
      access_token_expires_at: farFuture,
      refresh_token_expires_at: farFuture,
      updated_at: "2026-12-01T00:00:00.000Z",
    },
  ]);
  d.seed("games", [
    { id: "g-a", title: "Game A" },
    { id: "g-b", title: "Game B" },
    { id: "g-c", title: "Game C" },
    { id: "g-d", title: "Game D" },
  ]);
  d.seed("shopee_listings", [
    { item_id: 1, model_id: 0, game_id: "g-a" },
    { item_id: 2, model_id: 0, game_id: "g-b" },
    { item_id: 3, model_id: 0, game_id: "g-c" },
    { item_id: 4, model_id: 0, game_id: "g-d" },
  ]);
  d.seed("steam_accounts", [
    { id: "acc-a", username: "test_acct_a", status: "active", password_enc: null },
    { id: "acc-b", username: "test_acct_b", status: "active", password_enc: null },
    { id: "acc-c", username: "test_acct_c", status: "active", password_enc: null },
    { id: "acc-d", username: "test_acct_d", status: "active", password_enc: null },
  ]);
  d.seed("account_games", [
    { id: "ag-a", account_id: "acc-a", game_id: "g-a", created_at: "2026-01-01T00:00:00Z" },
    { id: "ag-b", account_id: "acc-b", game_id: "g-b", created_at: "2026-01-01T00:00:00Z" },
    { id: "ag-c", account_id: "acc-c", game_id: "g-c", created_at: "2026-01-01T00:00:00Z" },
    { id: "ag-d", account_id: "acc-d", game_id: "g-d", created_at: "2026-01-01T00:00:00Z" },
  ]);
  return d;
}

/* ------------------------------------------------------------------------ */
/* Console capture (the route's ACTION REQUIRED lines are part of its contract) */
/* ------------------------------------------------------------------------ */

const realConsole = { error: console.error, warn: console.warn, info: console.info, log: console.log };
let logLines: string[] = [];

function captureConsole(): void {
  logLines = [];
  const grab = (...args: unknown[]) => {
    logLines.push(args.map(String).join(" "));
  };
  console.error = grab;
  console.warn = grab;
  console.info = grab;
  console.log = grab;
}

function restoreConsole(): void {
  Object.assign(console, realConsole);
}

const envSnapshot = { ...process.env };

beforeEach(async () => {
  net = freshNet();
  globalThis.fetch = fakeFetch as typeof fetch;
  db = await makeDb();
  (globalThis as Record<string, unknown>)[DB_SLOT] = db;
  for (const k of ["SHOPEE_AUTO_FULFILL", "SHOPEE_AUTO_SHIP", "SHOPEE_RECEIPT_NUDGE", "SHOPEE_PUSH_PARTNER_KEY"]) {
    if (envSnapshot[k] === undefined) delete process.env[k];
    else process.env[k] = envSnapshot[k];
  }
  captureConsole();
});

afterEach(() => {
  restoreConsole();
  globalThis.fetch = realFetch;
  delete (globalThis as Record<string, unknown>)[DB_SLOT];
});

/* ------------------------------------------------------------------------ */
/* Request helpers                                                           */
/* ------------------------------------------------------------------------ */

function sign(body: string, key = PUSH_KEY, callbackUrl = CALLBACK_URL): string {
  return createHmac("sha256", key).update(`${callbackUrl}|${body}`).digest("hex");
}

function pushBody(orderSn: string | null, status = "READY_TO_SHIP"): string {
  return JSON.stringify({
    code: 3,
    shop_id: SHOP_ID,
    timestamp: 1_765_000_100,
    data: orderSn === null ? { status } : { ordersn: orderSn, status, update_time: 1_765_000_100 },
  });
}

async function push(body: string, authorization: string | null = sign(body)): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authorization !== null) headers.Authorization = authorization;
  return POST(new Request(CALLBACK_URL, { method: "POST", body, headers }));
}

function paidOrder(orderSn: string, itemIds: number[], status = "READY_TO_SHIP"): void {
  net.orders.set(orderSn, {
    order_status: status,
    item_list: itemIds.map((id) => ({ item_id: id, model_id: 0, item_name: `Listing ${id}` })),
  });
}

function pushLog(): Row[] {
  return db.rows("shopee_push_log");
}

function ordersFor(orderSn: string): Row[] {
  return db.rows("orders").filter((o) => o.shopee_order_id === orderSn);
}

function linesFor(orderRowId: unknown): Row[] {
  return db
    .rows("order_games")
    .filter((l) => l.order_id === orderRowId)
    .sort((a, b) => Number(a.position) - Number(b.position));
}

function assertNoUnexpectedNetwork(): void {
  assert.deepEqual(net.unexpected, [], "no call may leave the stubbed Shopee paths");
}

/* ======================================================================== */
/* 1. Signature: signed vs unsigned, and WHICH key                           */
/* ======================================================================== */

test("unsigned push with no ordersn (Console 'Verify' handshake) answers 200 and is logged as unverified metadata", async () => {
  const body = JSON.stringify({ code: 0, data: {} });
  const res = await push(body, null);

  assert.equal(res.status, 200);
  assert.equal(await res.text(), "", "2xx with an EMPTY body");
  assert.equal(pushLog().length, 1, "every push is logged, signed or not");
  const row = pushLog()[0];
  assert.equal(row.signature_valid, false);
  assert.deepEqual(row.raw_payload, { unverified: true, bytes: body.length, prefix: body });
  assert.equal(net.orderDetailCalls.length, 0, "an unsigned request never reaches Shopee");
  assertNoUnexpectedNetwork();
});

test("unsigned push carrying an ordersn is rejected 401, logged, and fulfils nothing", async () => {
  const sn = "TESTSN0000001";
  paidOrder(sn, [1]);
  const body = pushBody(sn);
  const res = await push(body, "deadbeef");

  assert.equal(res.status, 401);
  assert.equal(pushLog().length, 1);
  assert.equal(pushLog()[0].signature_valid, false);
  assert.equal(pushLog()[0].ordersn, sn);
  assert.equal((pushLog()[0].raw_payload as Row).unverified, true, "unsigned body is not stored whole");
  assert.equal(net.orderDetailCalls.length, 0);
  assert.equal(net.sends.length, 0);
  assert.equal(net.ships.length, 0);
  assert.equal(db.rows("orders").length, 0);
  assert.ok(logLines.some((l) => l.includes("ACTION REQUIRED") && l.includes(sn)));
  assertNoUnexpectedNetwork();
});

test("a push signed with the API partner key (not the PUSH key) fails verification", async () => {
  const sn = "TESTSN0000002";
  paidOrder(sn, [1]);
  const body = pushBody(sn);
  const res = await push(body, sign(body, API_KEY));

  assert.equal(res.status, 401);
  assert.equal(pushLog()[0].signature_valid, false);
  assert.equal(db.rows("orders").length, 0);
  assert.equal(net.sends.length, 0);
});

test("the HMAC is over '<callback url>|<raw body>': signing the body alone, or another URL, fails", async () => {
  const sn = "TESTSN0000003";
  paidOrder(sn, [1]);
  const body = pushBody(sn);

  const bodyOnly = createHmac("sha256", PUSH_KEY).update(body).digest("hex");
  assert.equal((await push(body, bodyOnly)).status, 401);

  const otherUrl = sign(body, PUSH_KEY, "https://other.example.test/api/webhooks/shopee");
  assert.equal((await push(body, otherUrl)).status, 401);

  // A re-serialized body (same JSON, different bytes) must not verify either.
  const reserialized = JSON.stringify(JSON.parse(body), null, 1);
  assert.equal((await push(reserialized, sign(body))).status, 401);

  assert.equal(db.rows("orders").length, 0);
  assert.equal(net.orderDetailCalls.length, 0);
});

test("with SHOPEE_PUSH_PARTNER_KEY unset, a push signed with the push key is NOT accepted via the API-key fallback", async () => {
  delete process.env.SHOPEE_PUSH_PARTNER_KEY;
  const sn = "TESTSN0000004";
  paidOrder(sn, [1]);
  const body = pushBody(sn);
  const res = await push(body, sign(body, PUSH_KEY));
  assert.equal(res.status, 401);
  assert.ok(logLines.some((l) => l.includes("SHOPEE_PUSH_PARTNER_KEY is not set")));
});

test("a correctly signed push is logged whole with signature_valid=true", async () => {
  process.env.SHOPEE_AUTO_FULFILL = "false";
  const sn = "TESTSN0000005";
  const body = pushBody(sn);
  const res = await push(body);

  assert.equal(res.status, 200);
  assert.equal(await res.text(), "");
  assert.equal(pushLog().length, 1);
  const row = pushLog()[0];
  assert.equal(row.signature_valid, true);
  assert.equal(row.ordersn, sn);
  assert.equal(row.order_status, "READY_TO_SHIP");
  assert.equal(row.push_code, 3);
  assert.equal(row.shop_id, SHOP_ID);
  assert.deepEqual(row.raw_payload, JSON.parse(body), "signed push stored whole");
  // Kill switch off: logged, nothing else.
  assert.equal(net.orderDetailCalls.length, 0);
  assert.equal(db.rows("orders").length, 0);
});

/* ======================================================================== */
/* 2. Paid orders end to end                                                 */
/* ======================================================================== */

test("paid single-game order: orders row + one line + exactly one chat send + one ship, 200 empty", async () => {
  const sn = "TESTSN0000010";
  paidOrder(sn, [1]);
  const res = await push(pushBody(sn));

  assert.equal(res.status, 200);
  assert.equal(await res.text(), "");

  // The order row.
  const orders = ordersFor(sn);
  assert.equal(orders.length, 1);
  const order = orders[0];
  assert.equal(order.source, AUTOMATED_ORDER_SOURCE);
  assert.equal(order.verified, true);
  assert.equal(order.account_game_id, "ag-a");
  assert.equal(order.buyer_username, "test_buyer");

  // The game line, latched as delivered.
  const lines = linesFor(order.id);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].account_game_id, "ag-a");
  assert.equal(lines[0].shopee_item_id, 1);
  assert.ok(lines[0].delivered_at, "delivery latch set after a successful send");
  assert.equal(lines[0].delivery_error ?? null, null);

  // Exactly one chat message, to the buyer id from get_order_detail.
  assert.equal(net.orderDetailCalls.length, 1);
  assert.equal(net.sends.length, 1);
  assert.equal(net.sends[0].to_id, BUYER_USER_ID);
  assert.equal(net.sends[0].message_type, "text");
  assert.match(net.sends[0].text, /Game A/);
  assert.match(net.sends[0].text, new RegExp(`Order ID: ${sn}`));
  assert.match(net.sends[0].text, /Username: test_acct_a/);
  assert.doesNotMatch(net.sends[0].text, /Password:/, "no password_enc -> no password line");

  // Shipped once on Shopee, latch kept.
  assert.deepEqual(net.ships, [{ order_sn: sn }]);
  assert.ok(ordersFor(sn)[0].shipped_at, "ship latch set after a successful ship_order");

  // Push log: whole and verified.
  assert.equal(pushLog().length, 1);
  assert.equal(pushLog()[0].signature_valid, true);
  assertNoUnexpectedNetwork();
});

test("paid four-game order: one row, four lines in order, one message per game, shipped once", async () => {
  const sn = "TESTSN0000011";
  paidOrder(sn, [1, 2, 3, 4]);
  const res = await push(pushBody(sn));

  assert.equal(res.status, 200);
  const orders = ordersFor(sn);
  assert.equal(orders.length, 1);
  const lines = linesFor(orders[0].id);
  assert.deepEqual(
    lines.map((l) => l.account_game_id),
    ["ag-a", "ag-b", "ag-c", "ag-d"],
  );
  assert.ok(lines.every((l) => l.delivered_at), "every game line latched");

  assert.equal(net.sends.length, 4, "ONE message per game, not one combined");
  assert.deepEqual(
    net.sends.map((s) => s.text.split("\n")[1]),
    ["Game A", "Game B", "Game C", "Game D"],
    "sent in display order",
  );
  assert.ok(net.sends.every((s) => s.to_id === BUYER_USER_ID));
  assert.equal(net.ships.length, 1, "an order is shipped once, not once per game");
  assertNoUnexpectedNetwork();
});

test("receipt nudge (when enabled) follows a full delivery exactly once", async () => {
  process.env.SHOPEE_RECEIPT_NUDGE = "true";
  const sn = "TESTSN0000012";
  paidOrder(sn, [1, 2]);
  const res = await push(pushBody(sn));

  assert.equal(res.status, 200);
  assert.equal(net.sends.length, 3, "two deliveries + one nudge");
  assert.match(net.sends[2].text, new RegExp(sn));
  assert.doesNotMatch(net.sends[2].text, /Username:/, "the nudge carries no credential");
});

/* ======================================================================== */
/* 3. Idempotency: a retried push                                            */
/* ======================================================================== */

test("a retry of the same push sends nothing twice and ships nothing twice", async () => {
  process.env.SHOPEE_RECEIPT_NUDGE = "true";
  const sn = "TESTSN0000020";
  paidOrder(sn, [1, 2]);
  const body = pushBody(sn);

  const first = await push(body);
  assert.equal(first.status, 200);
  const sendsAfterFirst = net.sends.length;
  assert.equal(sendsAfterFirst, 3, "two deliveries + nudge on the first push");
  assert.equal(net.ships.length, 1);

  // Shopee redelivers the identical bytes (its 300s retry).
  const second = await push(body);
  assert.equal(second.status, 200, "a retry of a recorded order is still ACKed");
  assert.equal(net.sends.length, sendsAfterFirst, "no delivery message and no nudge re-sent");
  assert.equal(net.ships.length, 1, "ship_order not called again");
  assert.equal(ordersFor(sn).length, 1, "no duplicate orders row");
  assert.equal(linesFor(ordersFor(sn)[0].id).length, 2, "no duplicate game lines");
  assert.equal(pushLog().length, 2, "both deliveries of the push are logged");
  assertNoUnexpectedNetwork();
});

test("a later status push (SHIPPED) for a delivered order does not re-deliver", async () => {
  const sn = "TESTSN0000021";
  paidOrder(sn, [1]);
  assert.equal((await push(pushBody(sn))).status, 200);
  assert.equal(net.sends.length, 1);

  paidOrder(sn, [1], "SHIPPED");
  assert.equal((await push(pushBody(sn, "SHIPPED"))).status, 200);
  assert.equal(net.sends.length, 1);
  assert.equal(net.ships.length, 1);
});

/* ======================================================================== */
/* 4. Disputed and cancelled orders                                          */
/* ======================================================================== */

for (const status of ["IN_CANCEL", "TO_RETURN"]) {
  test(`${status} push: ACK, nothing allocated, nothing sent, not shipped, ACTION REQUIRED logged`, async () => {
    const sn = `TESTSN00000${status === "IN_CANCEL" ? "30" : "31"}`;
    paidOrder(sn, [1], status);
    const res = await push(pushBody(sn, status));

    assert.equal(res.status, 200, "ACK: a retry cannot change the buyer's request");
    assert.equal(await res.text(), "");
    assert.equal(net.orderDetailCalls.length, 1, "status is re-read from Shopee, not trusted from the push");
    assert.equal(db.rows("orders").length, 0, "no orders row");
    assert.equal(db.rows("order_games").length, 0, "no account allocated");
    assert.equal(net.sends.length, 0, "no password sent");
    assert.equal(net.ships.length, 0, "not shipped");
    assert.ok(logLines.some((l) => l.includes("ACTION REQUIRED") && l.includes(status)));
    assertNoUnexpectedNetwork();
  });
}

test("the push payload's own status is not trusted: a push saying READY_TO_SHIP for an IN_CANCEL order delivers nothing", async () => {
  const sn = "TESTSN0000032";
  paidOrder(sn, [1], "IN_CANCEL");
  const res = await push(pushBody(sn, "READY_TO_SHIP"));
  assert.equal(res.status, 200);
  assert.equal(net.sends.length, 0);
  assert.equal(db.rows("orders").length, 0);
});

test("CANCELLED push un-verifies the automated orders row, sends nothing, ships nothing", async () => {
  const sn = "TESTSN0000040";
  db.seed("orders", [
    {
      id: "o-cancel",
      shopee_order_id: sn,
      account_game_id: "ag-a",
      verified: true,
      source: AUTOMATED_ORDER_SOURCE,
      shipped_at: "2026-12-07T00:00:00Z",
    },
  ]);
  paidOrder(sn, [1], "CANCELLED");
  const res = await push(pushBody(sn, "CANCELLED"));

  assert.equal(res.status, 200);
  assert.equal(ordersFor(sn)[0].verified, false, "refunded buyer loses lookup access");
  assert.equal(net.sends.length, 0);
  assert.equal(net.ships.length, 0);
  assertNoUnexpectedNetwork();
});

test("CANCELLED push leaves a hand-made (manual) order verified — the admin owns it", async () => {
  const sn = "TESTSN0000041";
  db.seed("orders", [
    { id: "o-manual", shopee_order_id: sn, account_game_id: "ag-a", verified: true, source: "manual" },
  ]);
  paidOrder(sn, [1], "CANCELLED");
  const res = await push(pushBody(sn, "CANCELLED"));

  assert.equal(res.status, 200);
  assert.equal(ordersFor(sn)[0].verified, true);
});

test("a full CANCELLED lifecycle: delivered, then cancelled -> row un-verified, no second message", async () => {
  const sn = "TESTSN0000042";
  paidOrder(sn, [1]);
  assert.equal((await push(pushBody(sn))).status, 200);
  assert.equal(ordersFor(sn)[0].verified, true);
  assert.equal(net.sends.length, 1);

  paidOrder(sn, [1], "CANCELLED");
  assert.equal((await push(pushBody(sn, "CANCELLED"))).status, 200);
  assert.equal(ordersFor(sn)[0].verified, false);
  assert.equal(net.sends.length, 1);
  assert.equal(net.ships.length, 1);
});

test("UNPAID push: ACK, no row, nothing sent", async () => {
  const sn = "TESTSN0000043";
  net.orders.set(sn, { order_status: "UNPAID", pay_time: null, item_list: [{ item_id: 1 }] });
  const res = await push(pushBody(sn, "UNPAID"));
  assert.equal(res.status, 200);
  assert.equal(db.rows("orders").length, 0);
  assert.equal(net.sends.length, 0);
});

test("a paid status with no pay_time is not 'paid': NACK 500 so Shopee retries, nothing recorded", async () => {
  const sn = "TESTSN0000044";
  net.orders.set(sn, { order_status: "READY_TO_SHIP", pay_time: null, item_list: [{ item_id: 1 }] });
  const res = await push(pushBody(sn));
  assert.equal(res.status, 500);
  assert.equal(db.rows("orders").length, 0);
  assert.equal(net.sends.length, 0);
});

test("get_order_detail not finding the order: NACK 500 (nothing recorded, a retry can help)", async () => {
  const sn = "TESTSN0000045";
  // No facts registered -> order_list is empty -> not_found.
  const res = await push(pushBody(sn));
  assert.equal(res.status, 500);
  assert.equal(db.rows("orders").length, 0);
  assert.equal(net.sends.length, 0);
});

/* ======================================================================== */
/* 5. Unmapped items                                                         */
/* ======================================================================== */

test("an unmapped item on a mixed order gets a placeholder line, the mapped game is delivered and shipped, ACK", async () => {
  const sn = "TESTSN0000050";
  paidOrder(sn, [1, 999]);
  const res = await push(pushBody(sn));

  assert.equal(res.status, 200, "partial is still ACKed: a retry cannot invent a mapping");
  const orders = ordersFor(sn);
  assert.equal(orders.length, 1);
  const lines = linesFor(orders[0].id);
  assert.equal(lines.length, 2, "one line per item paid for, including the unmapped one");
  assert.equal(lines[0].account_game_id, "ag-a");
  assert.ok(lines[0].delivered_at);
  const placeholder = lines[1];
  assert.equal(placeholder.account_game_id, null, "placeholder line has no account");
  assert.equal(placeholder.shopee_item_id, 999);
  assert.equal(placeholder.delivered_at ?? null, null, "placeholder is never marked delivered");
  assert.match(String(placeholder.delivery_error ?? ""), /PLACEHOLDER/);

  assert.equal(net.sends.length, 1, "only the mapped game is messaged");
  assert.match(net.sends[0].text, /Game A/);
  assert.equal(net.ships.length, 1, "partial orders are still shipped (Chaison's call 2026-09-06)");
  assert.ok(logLines.some((l) => l.includes("ACTION REQUIRED") && l.includes("item_id=999")));
  assertNoUnexpectedNetwork();
});

test("a partial order does not get the receipt nudge (its text claims everything was sent)", async () => {
  process.env.SHOPEE_RECEIPT_NUDGE = "true";
  const sn = "TESTSN0000051";
  paidOrder(sn, [1, 999]);
  assert.equal((await push(pushBody(sn))).status, 200);
  assert.equal(net.sends.length, 1, "delivery only, no nudge");
});

test("an order whose only item is unmapped: ACK (no_mapping), no row, nothing sent or shipped", async () => {
  const sn = "TESTSN0000052";
  paidOrder(sn, [999]);
  const res = await push(pushBody(sn));

  assert.equal(res.status, 200);
  assert.equal(db.rows("orders").length, 0);
  assert.equal(net.sends.length, 0);
  assert.equal(net.ships.length, 0);
  assert.ok(logLines.some((l) => l.includes("ACTION REQUIRED") && l.includes("item_id=999")));
});

/* ======================================================================== */
/* 6. Oversized bodies in shopee_push_log                                    */
/* ======================================================================== */

test("an oversized UNSIGNED body is logged as size + short prefix only, and answered 200", async () => {
  const body = JSON.stringify({ code: 0, data: {}, junk: "x".repeat(MAX_LOGGED_PUSH_BYTES + 10) });
  const res = await push(body, null);

  assert.equal(res.status, 200);
  const row = pushLog()[0];
  assert.equal(row.signature_valid, false);
  const raw = row.raw_payload as { unverified: boolean; bytes: number; prefix: string };
  assert.equal(raw.unverified, true);
  assert.equal(raw.bytes, body.length);
  assert.equal(raw.prefix.length, UNVERIFIED_PREFIX_CHARS);
  assert.equal(raw.prefix, body.slice(0, UNVERIFIED_PREFIX_CHARS));
  assert.ok(JSON.stringify(row).length < 2_000, "stored row is bounded no matter what was sent");
});

test("an oversized SIGNED body is truncated in shopee_push_log too (not stored whole)", async () => {
  process.env.SHOPEE_AUTO_FULFILL = "false";
  const body = JSON.stringify({ code: 3, shop_id: SHOP_ID, data: {}, junk: "y".repeat(MAX_LOGGED_PUSH_BYTES) });
  assert.ok(body.length > MAX_LOGGED_PUSH_BYTES);
  const res = await push(body);

  assert.equal(res.status, 200);
  const row = pushLog()[0];
  assert.equal(row.signature_valid, true, "the signature itself was fine");
  const raw = row.raw_payload as { unverified: boolean; bytes: number; prefix: string };
  assert.equal(raw.unverified, false);
  assert.equal(raw.bytes, body.length);
  assert.equal(raw.prefix.length, UNVERIFIED_PREFIX_CHARS);
});

test("an unsigned push with an over-long ordersn has its short columns capped at 64 chars", async () => {
  const longSn = "Z".repeat(500);
  const body = pushBody(longSn);
  const res = await push(body, "not-a-signature");

  assert.equal(res.status, 401);
  const row = pushLog()[0];
  assert.equal(String(row.ordersn).length, 64);
});

/* ======================================================================== */
/* 7. Failed sends / ships and concurrent retries                            */
/* ======================================================================== */

test("a PROVEN failed chat send releases the latch (still ACK, still shipped) and the retry delivers it", async () => {
  const sn = "TESTSN0000060";
  paidOrder(sn, [1]);
  net.sendFailures.push("proven");
  const body = pushBody(sn);

  const first = await push(body);
  assert.equal(first.status, 200, "a chat problem never NACKs a recorded order");
  const line = linesFor(ordersFor(sn)[0].id)[0];
  assert.equal(line.delivered_at, null, "latch released: nothing reached the buyer");
  assert.match(String(line.delivery_error), /error_param/);
  assert.equal(net.ships.length, 1, "shipping is independent of the chat outcome");

  const retry = await push(body);
  assert.equal(retry.status, 200);
  assert.equal(net.sends.length, 2, "the retry re-sends the message that provably failed");
  assert.ok(linesFor(ordersFor(sn)[0].id)[0].delivered_at, "now latched");
  assert.equal(net.ships.length, 1, "not shipped twice");
});

test("an AMBIGUOUS chat send (HTTP 5xx) keeps the latch, so a retry never double-sends", async () => {
  const sn = "TESTSN0000061";
  paidOrder(sn, [1]);
  net.sendFailures.push("ambiguous");
  const body = pushBody(sn);

  assert.equal((await push(body)).status, 200);
  const line = linesFor(ordersFor(sn)[0].id)[0];
  assert.ok(line.delivered_at, "latch KEPT: the message may have landed");
  assert.ok(line.delivery_error, "the ambiguity is recorded for a human");
  const sendsAfterFirst = net.sends.length;

  assert.equal((await push(body)).status, 200);
  assert.equal(net.sends.length, sendsAfterFirst, "no auto-resend after an ambiguous send");
});

test("a PROVEN ship_order rejection releases the ship latch with ship_error, and the retry ships", async () => {
  const sn = "TESTSN0000062";
  paidOrder(sn, [1]);
  net.shipFailures.push("proven");
  const body = pushBody(sn);

  assert.equal((await push(body)).status, 200);
  assert.equal(ordersFor(sn)[0].shipped_at, null);
  assert.match(String(ordersFor(sn)[0].ship_error), /logistics\.test_rejection/);

  assert.equal((await push(body)).status, 200);
  assert.equal(net.ships.length, 2);
  assert.ok(ordersFor(sn)[0].shipped_at);
  assert.equal(net.sends.length, 1, "the delivered message is not re-sent");
});

test("an AMBIGUOUS ship_order (HTTP 5xx) keeps the ship latch, so a retry never ships twice", async () => {
  const sn = "TESTSN0000063";
  paidOrder(sn, [1]);
  net.shipFailures.push("ambiguous");
  const body = pushBody(sn);

  assert.equal((await push(body)).status, 200);
  assert.ok(ordersFor(sn)[0].shipped_at);
  assert.ok(ordersFor(sn)[0].ship_error);
  assert.equal((await push(body)).status, 200);
  assert.equal(net.ships.length, 1);
});

test("two copies of the same push in flight at once produce one row, one line set and one message per game", async () => {
  const sn = "TESTSN0000064";
  paidOrder(sn, [1, 2]);
  const body = pushBody(sn);

  const [a, b] = await Promise.all([push(body), push(body)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(ordersFor(sn).length, 1);
  assert.equal(linesFor(ordersFor(sn)[0].id).length, 2);
  assert.equal(net.sends.length, 2, "each game messaged exactly once across both requests");
  assert.equal(net.ships.length, 1);
});

test("a push that loses the orders race before the winner's lines land NACKs: no empty ship, no zero-lines alarm", async () => {
  // Without 0016 the winner's line insert takes two round trips (PGRST204,
  // then the retry without pricing), so a losing copy can read the order
  // row while it still has no lines. Made deterministic here: the moment
  // this push upserts, the concurrent winner's row (no lines yet) appears.
  const sn = "TESTSN0000067";
  paidOrder(sn, [1, 2]);
  let raced = false;
  db.options.failWhen = ({ table, op }) => {
    if (table === "orders" && op === "upsert" && !raced) {
      raced = true;
      db.seed("orders", [
        {
          id: "o-winner",
          shopee_order_id: sn,
          account_game_id: "ag-a",
          verified: true,
          source: "shopee_push",
          created_at: new Date().toISOString(),
          shipped_at: null,
        },
      ]);
    }
    return null;
  };
  const body = pushBody(sn);

  const loser = await push(body);
  assert.equal(loser.status, 500, "NACK so Shopee retries this copy");
  assert.equal(net.ships.length, 0, "never ships an order with nothing delivered");
  assert.equal(net.sends.length, 0);
  assert.ok(!logLines.some((l) => l.includes("NO game lines")), "no false zero-lines ACTION REQUIRED");

  // The winner's lines land.
  db.seed("order_games", [
    { order_id: "o-winner", account_game_id: "ag-a", shopee_item_id: 1, shopee_model_id: 0, position: 0, delivered_at: null },
    { order_id: "o-winner", account_game_id: "ag-b", shopee_item_id: 2, shopee_model_id: 0, position: 1, delivered_at: null },
  ]);
  // Shopee's retry of the NACKed copy delivers each game once and ships once.
  assert.equal((await push(body)).status, 200);
  assert.equal(net.ships.length, 1);
  assert.equal(net.sends.length, 2);
});

test("SHOPEE_AUTO_SHIP off: delivered but ship_order never called", async () => {
  process.env.SHOPEE_AUTO_SHIP = "false";
  const sn = "TESTSN0000065";
  paidOrder(sn, [1]);
  assert.equal((await push(pushBody(sn))).status, 200);
  assert.equal(net.sends.length, 1);
  assert.equal(net.ships.length, 0);
  assert.equal(ordersFor(sn)[0].shipped_at, null);
});

test("an unrecognised order_status NACKs 500 and records nothing", async () => {
  const sn = "TESTSN0000066";
  net.orders.set(sn, { order_status: "SOMETHING_NEW", item_list: [{ item_id: 1 }] });
  const res = await push(pushBody(sn));
  assert.equal(res.status, 500);
  assert.equal(db.rows("orders").length, 0);
  assert.equal(net.sends.length, 0);
});

/* ======================================================================== */
/* 8. Hand-made orders and malformed bodies                                  */
/* ======================================================================== */

test("a paid push for a hand-made (manual) order with lines: ACK, never messaged, never shipped", async () => {
  const sn = "TESTSN0000070";
  db.seed("orders", [
    { id: "o-hand", shopee_order_id: sn, account_game_id: "ag-a", verified: true, source: "manual" },
  ]);
  db.seed("order_games", [
    { id: "og-hand", order_id: "o-hand", account_game_id: "ag-a", shopee_item_id: 1, shopee_model_id: 0, position: 0 },
  ]);
  paidOrder(sn, [1]);
  const res = await push(pushBody(sn));

  assert.equal(res.status, 200);
  assert.equal(net.sends.length, 0, "the admin owns communication with this buyer");
  assert.equal(net.ships.length, 0, "the admin owns this order's shipping");
  assert.equal(linesFor("o-hand")[0].delivered_at, null, "left un-latched so a human can still send");
});

for (const [label, body] of [
  ["JSON null", "null"],
  ["a numeric ordersn", JSON.stringify({ code: 3, data: { ordersn: 12345 } })],
] as const) {
  // Regression (finding 2026-12-08): route.ts used to assume JSON.parse
  // returned an object and that data.ordersn was a string, so a body of
  // `null` or a numeric ordersn threw a TypeError and Next answered 500 to an
  // UNSIGNED request on a public endpoint. The contract is 200 (no usable
  // ordersn) or 401 — never an unhandled throw.
  test(`an unsigned body with ${label} is logged and answered without crashing the handler`, async () => {
    const res = await push(body, null);
    assert.ok(res.status === 200 || res.status === 401, `expected 200/401, got ${res.status}`);
    assert.equal(pushLog().length, 1);
    assert.equal(net.orderDetailCalls.length, 0);
  });
}
