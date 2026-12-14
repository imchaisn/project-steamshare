/**
 * Integration tests for the three cron route handlers:
 *   app/api/cron/follow-up/route.ts
 *   app/api/cron/chat-sweep/route.ts
 *   app/api/cron/boost/route.ts
 *
 * Each test imports the real GET handler and calls it with a constructed
 * Request. Everything below the handler is the production code path too —
 * lib/follow-up.ts, lib/chat-sweep.ts, lib/shopee-boost.ts, lib/shopee-api.ts,
 * lib/shopee-chat.ts, lib/shopee-auth.ts (token read + decrypt) — with only two
 * things swapped out:
 *
 *   1. The database. None of these routes takes an injected client; they all
 *      reach Supabase through `@/utils/supabase/admin`. A module hook (below)
 *      resolves that one specifier to a tiny virtual module that hands back
 *      the in-memory FakeSupabase from lib/testing/fake-supabase.ts. No
 *      production file is changed to make this possible.
 *   2. The network. globalThis.fetch is replaced for every test with a router
 *      that answers the Shopee paths each test sets up and THROWS on anything
 *      else, so nothing here can reach Shopee, Steam, Supabase or Anthropic.
 *
 * Why a module hook at all: bare `node --test` does not resolve the `@/`
 * tsconfig alias, extensionless relative imports (`import("./fulfillment")`),
 * or named exports from next/server (a CommonJS `module.exports = {...}`).
 * The hook teaches the loader those three things, for this process only.
 *
 * All ids, names and secrets below are made up. No real order id, buyer or
 * Steam username appears in this file.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FakeSupabase } from "../testing/fake-supabase.ts";

// ── Module hook ────────────────────────────────────────────────────────────

const ROOT = new URL("../../", import.meta.url);
const FAKE_ADMIN_URL = "cron-test:supabase-admin";
const NEXT_SERVER_URL = "cron-test:next-server";

type ResolveResult = { url: string; format?: string; shortCircuit?: boolean };
type ResolveContext = { parentURL?: string; conditions?: string[] };
type LoadResult = { format: string; source?: string; shortCircuit?: boolean };
type Hooks = {
  resolve?: (
    specifier: string,
    context: ResolveContext,
    nextResolve: (specifier: string, context?: ResolveContext) => ResolveResult,
  ) => ResolveResult;
  load?: (
    url: string,
    context: { format?: string },
    nextLoad: (url: string, context?: { format?: string }) => LoadResult,
  ) => LoadResult;
};

const registerHooks = (nodeModule as unknown as { registerHooks?: (hooks: Hooks) => unknown }).registerHooks;
if (typeof registerHooks !== "function") {
  throw new Error("these tests need node:module registerHooks (Node 22.15+ / 23.5+)");
}

function isFile(url: string): boolean {
  try {
    const p = fileURLToPath(url);
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Add the `.ts` (or `/index.ts`) a bundler would infer for an extensionless path. */
function withTsExtension(url: string): string {
  if (isFile(url)) return url;
  for (const candidate of [`${url}.ts`, `${url}.tsx`, `${url}/index.ts`]) {
    if (isFile(candidate)) return candidate;
  }
  return url;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/utils/supabase/admin") return { url: FAKE_ADMIN_URL, shortCircuit: true };
    if (specifier === "next/server") return { url: NEXT_SERVER_URL, shortCircuit: true };
    if (specifier.startsWith("@/")) {
      return nextResolve(withTsExtension(new URL(specifier.slice(2), ROOT).href), context);
    }
    // Only for project files: node_modules (CommonJS, real extensions) is
    // left entirely to Node's own resolver.
    const parent = context.parentURL ?? "";
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      parent.startsWith("file:") &&
      !parent.includes("/node_modules/")
    ) {
      const target = new URL(specifier, parent).href;
      const withExt = withTsExtension(target);
      if (withExt !== target) return nextResolve(withExt, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === FAKE_ADMIN_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function createAdminClient() {
            const db = globalThis.__CRON_TEST_DB__;
            if (!db) throw new Error("cron test: no fake database installed");
            return db;
          }
        `,
      };
    }
    if (url === NEXT_SERVER_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import { createRequire } from "node:module";
          const require = createRequire(${JSON.stringify(new URL("package.json", ROOT).href)});
          // The file path, not the "next/server" specifier: the resolve hook
          // above would send that specifier straight back to this module.
          const m = require(${JSON.stringify(fileURLToPath(new URL("node_modules/next/server.js", ROOT)))});
          export const NextResponse = m.NextResponse;
          export const NextRequest = m.NextRequest;
          export default m;
        `,
      };
    }
    return nextLoad(url, context);
  },
});

// ── Environment ────────────────────────────────────────────────────────────
// .env.local may be loaded by the test command. Pin every variable these code
// paths read so a developer's real settings can never steer a test (or turn
// on the AI path), and so nothing depends on what is set on this machine.

const TEST_SHOP_ID = 990001;
const TEST_CRON_SECRET = "test-cron-secret-not-real";
const TEST_API_SECRET = "test-api-secret-not-real";

const PINNED_ENV: Record<string, string | undefined> = {
  SHOPEE_ENV: "sandbox",
  SHOPEE_PARTNER_ID: "100001",
  SHOPEE_PARTNER_KEY: "test-partner-key-not-real",
  SHOPEE_SHOP_ID: String(TEST_SHOP_ID),
  ACCOUNTS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SHOPEE_API_HOST: undefined,
  SHOPEE_AUTH_HOST: undefined,
  SHOPEE_SELLERCHAT_SEND_PATH: undefined,
  SHOPEE_SELLERCHAT_RECIPIENT_PATH: undefined,
  ANTHROPIC_API_KEY: undefined,
  SHOPEE_CHAT_AI: undefined,
  NEXT_PUBLIC_SUPABASE_URL: undefined,
  SUPABASE_SERVICE_ROLE_KEY: undefined,
  CRON_SECRET: undefined,
  API_SECRET: undefined,
  SHOPEE_FOLLOW_UP: undefined,
};

function applyEnv(env: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
applyEnv(PINNED_ENV);

// ── Network stub ───────────────────────────────────────────────────────────

interface Captured {
  path: string;
  params: URLSearchParams;
  method: string;
  body: unknown;
}

type ShopeeHandler = (req: Captured) => unknown | Promise<unknown>;

const realFetch = globalThis.fetch;
let routes: Record<string, ShopeeHandler> = {};
let requests: Captured[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function stubFetch(input: unknown, init?: { method?: string; body?: unknown }): Promise<Response> {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as Request).url);
  const url = new URL(raw);
  let body: unknown = undefined;
  if (typeof init?.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  const req: Captured = { path: url.pathname, params: url.searchParams, method: init?.method ?? "GET", body };
  requests.push(req);
  const handler = routes[url.pathname];
  if (!handler) throw new Error(`cron test: unexpected network call to ${url.pathname}`);
  const out = await handler(req);
  return out instanceof Response ? out : json(out);
}

function calls(path: string): Captured[] {
  return requests.filter((r) => r.path === path);
}

// ── Fixtures ───────────────────────────────────────────────────────────────

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function newDb(): Promise<FakeSupabase> {
  const { encrypt } = await import("../encryption.ts");
  const db = new FakeSupabase();
  const now = Date.now();
  db.seed("shopee_auth", [
    {
      shop_id: TEST_SHOP_ID,
      access_token_enc: await encrypt("test-access-token"),
      refresh_token_enc: await encrypt("test-refresh-token"),
      // Far from expiry, so getValidAccessToken never tries a refresh.
      access_token_expires_at: new Date(now + 4 * HOUR).toISOString(),
      refresh_token_expires_at: new Date(now + 30 * DAY).toISOString(),
      updated_at: new Date(now - DAY).toISOString(),
    },
  ]);
  (globalThis as { __CRON_TEST_DB__?: unknown }).__CRON_TEST_DB__ = db;
  return db;
}

function cronRequest(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, { headers });
}

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

beforeEach(() => {
  applyEnv(PINNED_ENV);
  routes = {};
  requests = [];
  globalThis.fetch = stubFetch as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as { __CRON_TEST_DB__?: unknown }).__CRON_TEST_DB__;
});

const followUpRoute = () => import("../../app/api/cron/follow-up/route.ts");
const chatSweepRoute = () => import("../../app/api/cron/chat-sweep/route.ts");
const boostRoute = () => import("../../app/api/cron/boost/route.ts");

// ════════════════════════════════════════════════════════════════════════════
// /api/cron/follow-up
// ════════════════════════════════════════════════════════════════════════════

interface SeededOrder {
  id: string;
  sn: string;
  itemId: number;
}

/** One automated order, delivered four days ago (inside the 72 h – 25 d window). */
function seedDeliveredOrder(db: FakeSupabase, n: number, over: Record<string, unknown> = {}): SeededOrder {
  const now = Date.now();
  const sn = `TESTSN${String(n).padStart(4, "0")}`;
  const itemId = 500000 + n;
  db.seed("orders", [
    {
      shopee_order_id: sn,
      source: "shopee_push",
      created_at: new Date(now - 5 * DAY + n * 1000).toISOString(),
      follow_up_sent_at: null,
      follow_up_attempts: 0,
      follow_up_error: null,
      ...over,
    },
  ]);
  const row = db.rows("orders").find((r) => r.shopee_order_id === sn)!;
  db.seed("order_games", [
    {
      order_id: row.id,
      delivered_at: new Date(now - 4 * DAY + n * 1000).toISOString(),
      delivery_error: null,
      shopee_item_id: itemId,
    },
  ]);
  return { id: String(row.id), sn, itemId };
}

/** Shopee answers for the follow-up path: no reviews, a status per order, sends accepted. */
function followUpShopee(opts: {
  statusBySn: Record<string, string>;
  detailError?: Set<string>;
  reviewedSns?: Set<string>;
  sendError?: string;
}): void {
  routes["/api/v2/product/get_comment"] = (req) => {
    const itemId = Number(req.params.get("item_id"));
    const reviewed = [...(opts.reviewedSns ?? [])]
      .filter((sn) => 500000 + Number(sn.slice(6)) === itemId)
      .map((sn) => ({ order_sn: sn, rating_star: 5 }));
    return { response: { item_comment_list: reviewed, more: false } };
  };
  routes["/api/v2/order/get_order_detail"] = (req) => {
    const sn = String(req.params.get("order_sn_list"));
    if (opts.detailError?.has(sn)) return { error: "error_server", message: "test outage", request_id: "t" };
    return {
      request_id: "t",
      response: {
        order_list: [
          {
            order_sn: sn,
            order_status: opts.statusBySn[sn] ?? "COMPLETED",
            buyer_user_id: 700000 + Number(sn.slice(6)),
            item_list: [{ item_id: 500000 + Number(sn.slice(6)), model_id: 0, item_name: "Test Game" }],
          },
        ],
      },
    };
  };
  routes["/api/v2/sellerchat/send_message"] = () =>
    opts.sendError
      ? { error: opts.sendError, message: "test rejection", request_id: "t" }
      : { request_id: "t", response: { message_id: "m-1" } };
}

function sentTo(sn: string): boolean {
  return calls("/api/v2/sellerchat/send_message").some((c) => JSON.stringify(c.body).includes(sn));
}

test("follow-up: CRON_SECRET unset answers 503 and touches neither Shopee nor the database", async () => {
  const db = await newDb();
  seedDeliveredOrder(db, 1);
  process.env.SHOPEE_FOLLOW_UP = "true";
  const { GET } = await followUpRoute();

  const res = await GET(cronRequest("/api/cron/follow-up", bearer("anything")));
  assert.equal(res.status, 503);
  assert.equal(requests.length, 0);
  assert.equal(db.calls.length, 0);
});

test("follow-up: a missing or wrong bearer answers 401; the right one runs", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  process.env.API_SECRET = TEST_API_SECRET;
  const { GET } = await followUpRoute();

  assert.equal((await GET(cronRequest("/api/cron/follow-up"))).status, 401);
  assert.equal((await GET(cronRequest("/api/cron/follow-up", bearer("wrong")))).status, 401);
  // The cron secret is only accepted as a Bearer, not bare.
  assert.equal((await GET(cronRequest("/api/cron/follow-up", { authorization: TEST_CRON_SECRET }))).status, 401);
  // The cron secret is not an API secret.
  assert.equal((await GET(cronRequest("/api/cron/follow-up", { "x-api-secret": TEST_CRON_SECRET }))).status, 401);

  const ok = await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)));
  assert.equal(ok.status, 200);
  assert.equal(requests.length, 0, "auth checks alone never reach Shopee");
});

test("follow-up: the manual x-api-secret path works even before CRON_SECRET exists", async () => {
  await newDb();
  process.env.API_SECRET = TEST_API_SECRET;
  const { GET } = await followUpRoute();
  const res = await GET(cronRequest("/api/cron/follow-up", { "x-api-secret": TEST_API_SECRET }));
  assert.equal(res.status, 200);
});

test("follow-up: switched off unless SHOPEE_FOLLOW_UP is exactly 'true' — nothing is read or sent", async () => {
  const db = await newDb();
  seedDeliveredOrder(db, 1);
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  const { GET } = await followUpRoute();

  for (const flag of [undefined, "false", "TRUE", "1"]) {
    applyEnv({ SHOPEE_FOLLOW_UP: flag });
    const res = await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)));
    assert.equal(res.status, 200);
    const body = (await res.json()) as { enabled: boolean };
    assert.equal(body.enabled, false, `flag ${String(flag)} must not enable it`);
  }
  assert.equal(requests.length, 0);
  assert.equal(db.calls.filter((c) => c.table === "orders").length, 0);
});

test("follow-up: sends only to SHIPPED / TO_CONFIRM_RECEIVE / COMPLETED; cancel/return orders are latched, never asked", async () => {
  const db = await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  process.env.SHOPEE_FOLLOW_UP = "true";
  const statuses = ["SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED", "IN_CANCEL", "CANCELLED", "TO_RETURN"];
  const orders = statuses.map((_, i) => seedDeliveredOrder(db, i + 1));
  const statusBySn = Object.fromEntries(orders.map((o, i) => [o.sn, statuses[i]]));
  followUpShopee({ statusBySn });

  const { GET } = await followUpRoute();
  const res = await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; enabled: boolean; scanned: number; sent: number; skipped: number; failed: number };
  assert.equal(body.ok, true);
  assert.equal(body.enabled, true);
  assert.equal(body.scanned, 6);
  assert.equal(body.sent, 3);
  assert.equal(body.skipped, 3);
  assert.equal(body.failed, 0);

  assert.equal(calls("/api/v2/sellerchat/send_message").length, 3, "exactly one send per eligible order");
  for (let i = 0; i < orders.length; i++) {
    const o = orders[i];
    const row = db.rows("orders").find((r) => r.id === o.id)!;
    if (i < 3) {
      assert.ok(sentTo(o.sn), `${statuses[i]} must be asked`);
      assert.ok(row.follow_up_sent_at, `${statuses[i]} is latched as sent`);
      assert.equal(row.follow_up_error, null, "claim marker cleared after a settled send");
      assert.equal(row.follow_up_attempts, 1);
    } else {
      assert.ok(!sentTo(o.sn), `${statuses[i]} must never be asked`);
      assert.ok(row.follow_up_sent_at, `${statuses[i]} is latched so it never comes back`);
      assert.match(String(row.follow_up_error), /cancel\/return/);
    }
  }

  // The latch holds: a second run finds nothing left to do and sends nothing.
  requests = [];
  const again = (await (await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)))).json()) as {
    scanned: number;
    sent: number;
  };
  assert.equal(again.scanned, 0);
  assert.equal(again.sent, 0);
  assert.equal(calls("/api/v2/sellerchat/send_message").length, 0);
});

test("follow-up: a buyer who already reviewed is latched and not messaged", async () => {
  const db = await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  process.env.SHOPEE_FOLLOW_UP = "true";
  const reviewed = seedDeliveredOrder(db, 1);
  const fresh = seedDeliveredOrder(db, 2);
  followUpShopee({ statusBySn: {}, reviewedSns: new Set([reviewed.sn]) });

  const { GET } = await followUpRoute();
  const body = (await (await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)))).json()) as {
    sent: number;
    alreadyReviewed: number;
  };
  assert.equal(body.alreadyReviewed, 1);
  assert.equal(body.sent, 1);
  assert.ok(!sentTo(reviewed.sn));
  assert.ok(sentTo(fresh.sn));
  assert.ok(db.rows("orders").find((r) => r.id === reviewed.id)!.follow_up_sent_at);
});

test("follow-up: an unreadable order detail is counted as failed each run and retired after 3 attempts", async () => {
  const db = await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  process.env.SHOPEE_FOLLOW_UP = "true";
  const broken = seedDeliveredOrder(db, 1);
  followUpShopee({ statusBySn: {}, detailError: new Set([broken.sn]) });
  const { GET } = await followUpRoute();

  for (let run = 1; run <= 3; run++) {
    requests = [];
    const res = await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)));
    assert.equal(res.status, 200, "a Shopee failure is a successful run with a boring summary");
    const body = (await res.json()) as { scanned: number; failed: number; sent: number };
    assert.equal(body.scanned, 1, `run ${run} still sees the row`);
    assert.equal(body.failed, 1, `run ${run} counts the pre-claim failure`);
    assert.equal(body.sent, 0);
    const row = db.rows("orders")[0];
    assert.equal(row.follow_up_attempts, run, `run ${run} counts one attempt`);
    assert.equal(row.follow_up_sent_at, null, "a pre-claim failure never latches the row");
    assert.match(String(row.follow_up_error), /could not read the order detail/);
    assert.equal(calls("/api/v2/sellerchat/send_message").length, 0);
  }

  // Run 4: the attempt cap has retired it — not scanned, no Shopee detail call.
  requests = [];
  const body = (await (await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)))).json()) as {
    scanned: number;
    failed: number;
  };
  assert.equal(body.scanned, 0);
  assert.equal(body.failed, 0);
  assert.equal(calls("/api/v2/order/get_order_detail").length, 0);
});

test("follow-up: a not-yet-shipped order is held (skipped), counts an attempt, and is retired after 3", async () => {
  const db = await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  process.env.SHOPEE_FOLLOW_UP = "true";
  const waiting = seedDeliveredOrder(db, 1);
  followUpShopee({ statusBySn: { [waiting.sn]: "READY_TO_SHIP" } });
  const { GET } = await followUpRoute();

  for (let run = 1; run <= 3; run++) {
    const body = (await (await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)))).json()) as {
      skipped: number;
      sent: number;
    };
    assert.equal(body.skipped, 1);
    assert.equal(body.sent, 0);
    assert.equal(db.rows("orders")[0].follow_up_attempts, run);
  }
  const last = (await (await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)))).json()) as {
    scanned: number;
  };
  assert.equal(last.scanned, 0);
  assert.equal(calls("/api/v2/sellerchat/send_message").length, 0);
});

test("follow-up: a proven send failure releases the latch for a later run", async () => {
  const db = await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  process.env.SHOPEE_FOLLOW_UP = "true";
  seedDeliveredOrder(db, 1);
  followUpShopee({ statusBySn: {}, sendError: "error_param" });
  const { GET } = await followUpRoute();

  const body = (await (await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)))).json()) as {
    sent: number;
    failed: number;
  };
  assert.equal(body.sent, 0);
  assert.equal(body.failed, 1);
  const row = db.rows("orders")[0];
  assert.equal(row.follow_up_sent_at, null, "released, so tomorrow's run retries it");
  assert.equal(row.follow_up_attempts, 1, "the claim counted an attempt");
  assert.match(String(row.follow_up_error), /proven not sent/);
});

test("follow-up: an ambiguous send (HTTP 502) keeps the latch — a duplicate ask is worse than a missing one", async () => {
  const db = await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  process.env.SHOPEE_FOLLOW_UP = "true";
  seedDeliveredOrder(db, 1);
  followUpShopee({ statusBySn: {} });
  routes["/api/v2/sellerchat/send_message"] = () => json({ message: "bad gateway" }, 502);
  const { GET } = await followUpRoute();

  const body = (await (await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)))).json()) as {
    sent: number;
    failed: number;
  };
  assert.equal(body.sent, 0);
  assert.equal(body.failed, 1);
  assert.equal(calls("/api/v2/sellerchat/send_message").length, 1, "an ambiguous send is never retried");
  const row = db.rows("orders")[0];
  assert.ok(row.follow_up_sent_at, "latch kept");
  assert.match(String(row.follow_up_error), /AMBIGUOUS/);

  // And the next run does not try again.
  requests = [];
  const again = (await (await GET(cronRequest("/api/cron/follow-up", bearer(TEST_CRON_SECRET)))).json()) as {
    scanned: number;
  };
  assert.equal(again.scanned, 0);
  assert.equal(calls("/api/v2/sellerchat/send_message").length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// /api/cron/chat-sweep
// ════════════════════════════════════════════════════════════════════════════

const SHOP_CHAT_USER = "880000001";

/** A Shopee nanosecond timestamp `minutesAgo` in the past. */
function nanosAgo(minutesAgo: number): string {
  return (BigInt(Date.now() - minutesAgo * 60_000) * BigInt(1_000_000)).toString();
}

interface TestConversation {
  id: string;
  buyerId: string;
  name: string;
  minutesAgo: number;
}

function conversation(n: number, minutesAgo: number): TestConversation {
  return { id: `conv-${n}`, buyerId: String(600000 + n), name: `test-buyer-${n}`, minutesAgo };
}

function chatShopee(
  convs: TestConversation[],
  opts: {
    readFails?: Record<string, "shopee_error" | "network">;
    sendThrowsFor?: Set<string>;
    sendErrorFor?: Set<string>;
  } = {},
): void {
  routes["/api/v2/sellerchat/get_conversation_list"] = () => ({
    response: {
      conversations: convs.map((c) => ({
        conversation_id: c.id,
        to_id: c.buyerId,
        to_name: c.name,
        latest_message_from_id: c.buyerId,
        latest_message_content: { text: "hi, is this game still available?" },
        last_message_timestamp: nanosAgo(c.minutesAgo),
        unread_count: 1,
      })),
    },
  });
  routes["/api/v2/sellerchat/get_message"] = (req) => {
    const id = String(req.params.get("conversation_id"));
    const fail = opts.readFails?.[id];
    if (fail === "network") throw new TypeError("fetch failed (test network drop)");
    if (fail === "shopee_error") return { error: "error_server", message: "test outage" };
    const c = convs.find((x) => x.id === id)!;
    return {
      response: {
        messages: [
          { from_id: c.buyerId, message_type: "text", content: { text: "hi, is this game still available?" } },
          { from_id: SHOP_CHAT_USER, message_type: "text", content: { text: "Thanks for your order (manual reply)" } },
        ],
      },
    };
  };
  routes["/api/v2/sellerchat/send_message"] = (req) => {
    const toId = String((req.body as { to_id?: number }).to_id);
    if (opts.sendThrowsFor?.has(toId)) throw new TypeError("fetch failed (test network drop)");
    if (opts.sendErrorFor?.has(toId)) return { error: "error_param", message: "test rejection" };
    return { response: { message_id: `m-${toId}` } };
  };
}

function sentToBuyers(): string[] {
  return calls("/api/v2/sellerchat/send_message").map((c) => String((c.body as { to_id?: number }).to_id));
}

interface SweepBody {
  ok: boolean;
  scanned: number;
  awaitingReply: number;
  sent: number;
  results: Array<{ conversationId: string; action: string; detail?: string }>;
}

test("chat-sweep: neither secret set answers 503; a wrong or missing credential answers 401", async () => {
  await newDb();
  const { GET } = await chatSweepRoute();
  assert.equal((await GET(cronRequest("/api/cron/chat-sweep", bearer("anything")))).status, 503);

  process.env.CRON_SECRET = TEST_CRON_SECRET;
  assert.equal((await GET(cronRequest("/api/cron/chat-sweep"))).status, 401);
  assert.equal((await GET(cronRequest("/api/cron/chat-sweep", bearer("wrong")))).status, 401);
  assert.equal((await GET(cronRequest("/api/cron/chat-sweep", { "x-api-secret": TEST_CRON_SECRET }))).status, 401);
  assert.equal(requests.length, 0, "no Shopee call before auth passes");
});

test("chat-sweep: the cron bearer and the API secret both authorise a run", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  process.env.API_SECRET = TEST_API_SECRET;
  chatShopee([]);
  const { GET } = await chatSweepRoute();
  assert.equal((await GET(cronRequest("/api/cron/chat-sweep", bearer(TEST_CRON_SECRET)))).status, 200);
  assert.equal((await GET(cronRequest("/api/cron/chat-sweep", { "x-api-secret": TEST_API_SECRET }))).status, 200);
});

test("chat-sweep: one failing thread does not abort the run — the others are still answered", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  // Newest first: A ok, B unreadable (Shopee error), C unreadable (network), D send throws, E ok.
  const a = conversation(1, 20);
  const b = conversation(2, 40);
  const c = conversation(3, 60);
  const d = conversation(4, 80);
  const e = conversation(5, 100);
  chatShopee([a, b, c, d, e], {
    readFails: { [b.id]: "shopee_error", [c.id]: "network" },
    sendThrowsFor: new Set([d.buyerId]),
  });

  const { GET } = await chatSweepRoute();
  const res = await GET(cronRequest("/api/cron/chat-sweep", bearer(TEST_CRON_SECRET)));
  assert.equal(res.status, 200);
  const body = (await res.json()) as SweepBody;
  assert.equal(body.ok, true);
  assert.equal(body.scanned, 5);
  assert.equal(body.awaitingReply, 5);
  assert.equal(body.sent, 2);
  assert.deepEqual(sentToBuyers().sort(), [a.buyerId, d.buyerId, e.buyerId].sort(), "D was attempted, B/C never");

  const byConv = new Map(body.results.map((r) => [r.conversationId, r]));
  assert.equal(byConv.get(a.id)?.action, "sent");
  assert.equal(byConv.get(e.id)?.action, "sent", "the thread AFTER the failures is still answered");
  assert.equal(byConv.get(b.id)?.action, "error");
  assert.match(String(byConv.get(b.id)?.detail), /could not read thread/);
  assert.equal(byConv.get(c.id)?.action, "error");
  assert.equal(byConv.get(d.id)?.action, "error");
  assert.equal(body.results.length, 5, "every thread is accounted for");

  // Each reply carries the auto-assist marker, so the next run's loop guard sees it.
  for (const call of calls("/api/v2/sellerchat/send_message")) {
    assert.match(JSON.stringify(call.body), /\[GameShare Assist\]/);
  }
});

test("chat-sweep: a Shopee-rejected send is one error, not the end of the run", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  const a = conversation(1, 20);
  const b = conversation(2, 40);
  chatShopee([a, b], { sendErrorFor: new Set([a.buyerId]) });

  const { GET } = await chatSweepRoute();
  const body = (await (await GET(cronRequest("/api/cron/chat-sweep", bearer(TEST_CRON_SECRET)))).json()) as SweepBody;
  assert.equal(body.ok, true);
  assert.equal(body.sent, 1);
  const byConv = new Map(body.results.map((r) => [r.conversationId, r]));
  assert.equal(byConv.get(a.id)?.action, "error");
  assert.equal(byConv.get(b.id)?.action, "sent");
});

test("chat-sweep: a thread whose last shop message was an auto-assist is skipped for a human, not answered twice", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  const a = conversation(1, 20);
  const b = conversation(2, 40);
  chatShopee([a, b]);
  const plain = routes["/api/v2/sellerchat/get_message"];
  routes["/api/v2/sellerchat/get_message"] = (req) => {
    if (req.params.get("conversation_id") !== a.id) return plain(req);
    return {
      response: {
        messages: [
          { from_id: a.buyerId, message_type: "text", content: { text: "still not working" } },
          { from_id: SHOP_CHAT_USER, message_type: "text", content: { text: "[GameShare Assist] earlier reply" } },
        ],
      },
    };
  };
  const { GET } = await chatSweepRoute();
  const body = (await (await GET(cronRequest("/api/cron/chat-sweep", bearer(TEST_CRON_SECRET)))).json()) as SweepBody;
  const byConv = new Map(body.results.map((r) => [r.conversationId, r]));
  assert.equal(byConv.get(a.id)?.action, "skipped_already_assisted");
  assert.equal(byConv.get(b.id)?.action, "sent", "the skipped thread does not use up the run");
  assert.deepEqual(sentToBuyers(), [b.buyerId]);
});

test("chat-sweep: an HTTP 5xx answer to a send is not reported as sent", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  const a = conversation(1, 20);
  chatShopee([a]);
  routes["/api/v2/sellerchat/send_message"] = () => json({ message: "internal error" }, 500);
  const { GET } = await chatSweepRoute();
  const body = (await (await GET(cronRequest("/api/cron/chat-sweep", bearer(TEST_CRON_SECRET)))).json()) as SweepBody;
  assert.equal(body.sent, 0);
  assert.notEqual(body.results[0]?.action, "sent");
  assert.match(String(body.results[0]?.detail), /delivery unknown/);
});

test("chat-sweep: a conversation-list failure answers 200 with ok:false and sends nothing", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  routes["/api/v2/sellerchat/get_conversation_list"] = () => ({ error: "error_auth", message: "test" });
  const { GET } = await chatSweepRoute();
  const res = await GET(cronRequest("/api/cron/chat-sweep", bearer(TEST_CRON_SECRET)));
  assert.equal(res.status, 200, "a non-2xx would invite a scheduler retry");
  const body = (await res.json()) as SweepBody;
  assert.equal(body.ok, false);
  assert.equal(calls("/api/v2/sellerchat/send_message").length, 0);
});

test("chat-sweep: dryRun=1 reads threads but sends nothing", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  chatShopee([conversation(1, 20), conversation(2, 40)]);
  const { GET } = await chatSweepRoute();
  const body = (await (await GET(cronRequest("/api/cron/chat-sweep?dryRun=1", bearer(TEST_CRON_SECRET)))).json()) as SweepBody;
  assert.equal(body.sent, 0);
  assert.deepEqual(body.results.map((r) => r.action), ["would_send", "would_send"]);
  assert.equal(calls("/api/v2/sellerchat/send_message").length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// /api/cron/boost
// ════════════════════════════════════════════════════════════════════════════

interface BoostBody {
  ok: boolean;
  dryRun: boolean;
  coolingDown: number[];
  picked: number[];
  boosted: number[];
  note?: string;
}

/** A catalogue of `count` listings; `cooling` maps item id -> cool_down_second. */
function boostShopee(count: number, cooling: Record<number, number> = {}): void {
  const ids = Array.from({ length: count }, (_, i) => 300001 + i);
  routes["/api/v2/product/get_boosted_list"] = () => ({
    response: {
      item_list: Object.entries(cooling).map(([id, s]) => ({ item_id: Number(id), cool_down_second: s })),
    },
  });
  routes["/api/v2/product/get_item_list"] = (req) => {
    const offset = Number(req.params.get("offset"));
    const page = ids.slice(offset, offset + 100);
    const next = offset + page.length;
    return {
      response: { item: page.map((item_id) => ({ item_id })), has_next_page: next < ids.length, next_offset: next },
    };
  };
  routes["/api/v2/product/get_item_extra_info"] = (req) => {
    const list = String(req.params.get("item_id_list")).split(",").map(Number);
    return {
      response: { item_list: list.map((item_id, i) => ({ item_id, sale: i % 3 === 0 ? 4 + (i % 5) : 0, views: 10 + i })) },
    };
  };
  routes["/api/v2/product/boost_item"] = (req) => {
    const list = ((req.body as { item_id_list?: number[] }).item_id_list ?? []).map(Number);
    return { response: { success_list: { item_id_list: list }, failure_list: [] } };
  };
}

function boostedRequested(): number[][] {
  return calls("/api/v2/product/boost_item").map((c) => ((c.body as { item_id_list?: number[] }).item_id_list ?? []).map(Number));
}

test("boost: neither secret set answers 503; a wrong credential answers 401", async () => {
  await newDb();
  const { GET } = await boostRoute();
  assert.equal((await GET(cronRequest("/api/cron/boost", bearer("anything")))).status, 503);
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  assert.equal((await GET(cronRequest("/api/cron/boost"))).status, 401);
  assert.equal((await GET(cronRequest("/api/cron/boost", bearer("wrong")))).status, 401);
  assert.equal(requests.length, 0);
});

test("boost: with every slot free it bumps exactly five distinct listings", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  boostShopee(150); // more than one get_item_list page
  const { GET } = await boostRoute();
  const res = await GET(cronRequest("/api/cron/boost", bearer(TEST_CRON_SECRET)));
  assert.equal(res.status, 200);
  const body = (await res.json()) as BoostBody;
  assert.equal(body.ok, true);
  assert.equal(body.picked.length, 5);
  assert.equal(new Set(body.picked).size, 5);
  const sent = boostedRequested();
  assert.equal(sent.length, 1, "one boost_item call");
  assert.equal(sent[0].length, 5);
  assert.deepEqual(body.boosted.sort(), [...sent[0]].sort());
});

test("boost: listings still cooling down use up slots — never more than five in flight", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  boostShopee(30, { 300001: 3600, 300004: 120, 300010: 0 }); // 300010 has finished cooling
  const { GET } = await boostRoute();
  const body = (await (await GET(cronRequest("/api/cron/boost", bearer(TEST_CRON_SECRET)))).json()) as BoostBody;
  assert.deepEqual(body.coolingDown.sort(), [300001, 300004]);
  const sent = boostedRequested();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 3, "5 slots - 2 cooling = 3");
  assert.ok(!sent[0].includes(300001) && !sent[0].includes(300004), "a cooling listing is never re-bumped");
  assert.ok(sent[0].length + body.coolingDown.length <= 5);
});

test("boost: all five slots cooling — no boost_item call at all", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  boostShopee(30, { 300001: 100, 300002: 200, 300003: 300, 300004: 400, 300005: 500 });
  const { GET } = await boostRoute();
  const body = (await (await GET(cronRequest("/api/cron/boost", bearer(TEST_CRON_SECRET)))).json()) as BoostBody;
  assert.equal(body.ok, true);
  assert.deepEqual(body.picked, []);
  assert.equal(body.note, "all slots busy");
  assert.equal(calls("/api/v2/product/boost_item").length, 0);
});

test("boost: dryRun=1 reports the picks without bumping", async () => {
  await newDb();
  process.env.API_SECRET = TEST_API_SECRET;
  boostShopee(12);
  const { GET } = await boostRoute();
  const body = (await (await GET(cronRequest("/api/cron/boost?dryRun=1", { "x-api-secret": TEST_API_SECRET }))).json()) as BoostBody;
  assert.equal(body.dryRun, true);
  assert.equal(body.picked.length, 5);
  assert.deepEqual(body.boosted, []);
  assert.equal(calls("/api/v2/product/boost_item").length, 0);
});

test("boost: a Shopee error answers 200 with ok:false and bumps nothing", async () => {
  await newDb();
  process.env.CRON_SECRET = TEST_CRON_SECRET;
  boostShopee(12);
  routes["/api/v2/product/get_boosted_list"] = () => ({ error: "error_auth", message: "test" });
  const { GET } = await boostRoute();
  const res = await GET(cronRequest("/api/cron/boost", bearer(TEST_CRON_SECRET)));
  assert.equal(res.status, 200);
  const body = (await res.json()) as BoostBody;
  assert.equal(body.ok, false);
  assert.match(String(body.note), /get_boosted_list/);
  assert.equal(calls("/api/v2/product/boost_item").length, 0);
});
