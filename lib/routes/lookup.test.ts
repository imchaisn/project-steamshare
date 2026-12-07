/**
 * Integration tests for app/api/lookup/route.ts — the public buyer endpoint
 * that hands out Steam credentials and Guard codes.
 *
 * HOW THE ROUTE IS LOADED. The route (and lib/rate-limit.ts, lib/shopee.ts,
 * lib/code-source/log.ts) import through the `@/` tsconfig alias, which bare
 * `node --test` cannot resolve, and they build their own Supabase client with
 * createAdminClient(). Production code has no injection seam for either, and
 * this file may not change production code. So, before the route is imported,
 * a resolve hook (node:module registerHooks, built in, test-process only):
 *   - maps `@/x` to `<repo>/x.ts` or `<repo>/x/index.ts`, and adds `.ts` to
 *     extensionless relative imports (`./rate-limit-constants`);
 *   - maps `next/server` to `next/server.js` (next has no exports map);
 *   - maps `@/utils/supabase/admin` to an in-memory module whose
 *     createAdminClient() returns the FakeSupabase the current test installed.
 * Every other module is the real one.
 *
 * NO NETWORK. global fetch is replaced for the whole file. Any request the
 * current test did not explicitly expect throws, so a regression that makes
 * the route call Shopee, Steam, a supplier or Supabase fails loudly instead of
 * going out. The Supabase env vars are deleted as a second guard. The
 * encryption key and API secret are random per run; nothing here is real.
 */
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { FakeSupabase } from "../testing/fake-supabase.ts";
import { MAX_WEIGHTED_ATTEMPTS_PER_ORDER, MAX_WEIGHTED_ATTEMPTS_PER_IP, FAILED_ATTEMPT_WEIGHT } from "../rate-limit-constants.ts";
import { REFRESH_COOLDOWN_MS } from "../lookup-input.ts";

// ── Environment (before anything reads it) ────────────────────────────────
process.env.ACCOUNTS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
const API_SECRET = `test-secret-${randomBytes(12).toString("hex")}`;
process.env.API_SECRET = API_SECRET;
process.env.SUPPLIER_CODE_SOURCE = "true";
delete process.env.SUPPLIER_CODE_CACHE_MS;
delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

// ── Module resolution hook (test process only) ────────────────────────────
const ROOT = new URL("../../", import.meta.url);
const DB_GLOBAL = "__lookupRouteTestDb";
const FAKE_ADMIN_URL =
  "data:text/javascript," +
  encodeURIComponent(
    `export function createAdminClient() {
       const db = globalThis.${DB_GLOBAL};
       if (!db) throw new Error("lookup.test: no fake database installed");
       return db;
     }`,
  );

type ResolveResult = { url: string; format?: string; shortCircuit?: boolean };
type NextResolve = (specifier: string, context?: unknown) => ResolveResult;
const { registerHooks } = nodeModule as unknown as {
  registerHooks: (hooks: {
    resolve: (specifier: string, context: { parentURL?: string }, next: NextResolve) => ResolveResult;
  }) => unknown;
};

function firstExisting(baseHref: string): string | null {
  for (const candidate of [`${baseHref}.ts`, `${baseHref}/index.ts`]) {
    if (existsSync(fileURLToPath(candidate))) return candidate;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/utils/supabase/admin") {
      return { url: FAKE_ADMIN_URL, format: "module", shortCircuit: true };
    }
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    if (specifier.startsWith("@/")) {
      const hit = firstExisting(new URL(specifier.slice(2), ROOT).href);
      if (hit) return nextResolve(hit, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[cm]?[jt]s$/.test(specifier) &&
      context.parentURL?.startsWith(ROOT.href)
    ) {
      const hit = firstExisting(new URL(specifier, context.parentURL).href);
      if (hit) return nextResolve(hit, context);
    }
    return nextResolve(specifier, context);
  },
});

// ── Network guard ─────────────────────────────────────────────────────────
interface FetchCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}
type FetchHandler = (call: FetchCall) => Response | Promise<Response>;

const realFetch = globalThis.fetch;
let fetchCalls: FetchCall[] = [];
let fetchHandler: FetchHandler | null = null;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const call: FetchCall = {
    url,
    method: (init?.method ?? "GET").toUpperCase(),
    headers: new Headers(init?.headers),
    body: typeof init?.body === "string" ? init.body : null,
  };
  fetchCalls.push(call);
  if (!fetchHandler) throw new Error(`lookup.test: unexpected network call to ${url}`);
  return fetchHandler(call);
}) as typeof fetch;

after(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as Record<string, unknown>)[DB_GLOBAL];
});

// Imported only now, so the hook and env above are in place first.
const { POST } = await import("../../app/api/lookup/route.ts");
const { encrypt } = await import("../encryption.ts");
const { generateSteamGuardCode } = await import("../totp.ts");
const { clearCodeCache } = await import("../code-source/cache.ts");

// ── Fixtures ──────────────────────────────────────────────────────────────
const NOT_FOUND = "Order not found or not verified";
const UNAVAILABLE = "Account temporarily unavailable, contact support";
const BUYER_IP = "203.0.113.10";
const STEAM_ALPHABET = /^[23456789BCDFGHJKMNPQRTVWXY]{5}$/;
const CYBERSPACE = "cyberspace.cyou";

let db: FakeSupabase;

beforeEach(() => {
  db = new FakeSupabase();
  (globalThis as Record<string, unknown>)[DB_GLOBAL] = db;
  fetchCalls = [];
  fetchHandler = null;
  clearCodeCache();
});

interface GameSpec {
  title: string;
  username: string;
  password: string;
  status?: string;
  /** base64 Guard seed; defaults to a random one. */
  sharedSecret?: string;
  /** Supplier mapping on the order_games line (migration 0014). */
  supplierSite?: string | null;
  supplierOrderId?: string | null;
}

interface SeededOrder {
  orderRowId: string;
  gameIds: string[];
  secrets: string[];
}

async function seedOrder(
  shopeeOrderId: string,
  games: GameSpec[],
  { verified = true }: { verified?: boolean } = {},
): Promise<SeededOrder> {
  const orderRowId = `order-row-${shopeeOrderId}`;
  db.seed("orders", [
    {
      id: orderRowId,
      shopee_order_id: shopeeOrderId,
      verified,
      account_game_id: null,
      supplier_site: null,
      supplier_order_id: null,
    },
  ]);
  const gameIds: string[] = [];
  const secrets: string[] = [];
  for (const [i, g] of games.entries()) {
    const key = `${shopeeOrderId}-${i}`;
    const secret = g.sharedSecret ?? randomBytes(20).toString("base64");
    secrets.push(secret);
    db.seed("steam_accounts", [
      {
        id: `acct-${key}`,
        username: g.username,
        password_enc: await encrypt(g.password),
        shared_secret_enc: await encrypt(secret),
        status: g.status ?? "active",
        code_source: "totp",
        supplier_site: null,
        supplier_order_id: null,
      },
    ]);
    db.seed("games", [{ id: `game-${key}`, title: g.title }]);
    db.seed("account_games", [{ id: `ag-${key}`, account_id: `acct-${key}`, game_id: `game-${key}` }]);
    db.seed("order_games", [
      {
        id: `og-${key}`,
        order_id: orderRowId,
        account_game_id: `ag-${key}`,
        position: i,
        supplier_site: g.supplierSite ?? null,
        supplier_order_id: g.supplierOrderId ?? null,
      },
    ]);
    gameIds.push(`og-${key}`);
  }
  return { orderRowId, gameIds, secrets };
}

function lookupRequest(
  body: unknown,
  { ip = BUYER_IP, headers = {} }: { ip?: string; headers?: Record<string, string> } = {},
): Request {
  return new Request("http://localhost/api/lookup", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function call(body: unknown, opts?: Parameters<typeof lookupRequest>[1]) {
  const response = await POST(lookupRequest(body, opts));
  return { response, status: response.status, json: (await response.json()) as Record<string, unknown> };
}

function attempts() {
  return db.rows("lookup_attempts").filter((r) => !String(r.ip).startsWith("refresh:"));
}

/** Rows that would sit in a bucket from earlier traffic, inside the window. */
function seedAttempts(count: number, row: { ip?: string; order_id?: string | null; outcome: string }, i0 = 0) {
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  db.seed(
    "lookup_attempts",
    Array.from({ length: count }, (_, i) => ({
      ip: row.ip ?? `198.51.100.${(i0 + i) % 250}`,
      order_id: row.order_id ?? null,
      outcome: row.outcome,
      created_at: createdAt,
    })),
  );
}

/** Stub of cyberspace.cyou's two-step CSRF + /guide_code contract. */
function cyberspaceStub(code: string): FetchHandler {
  return (c) => {
    if (c.method === "GET" && c.url === `https://${CYBERSPACE}/`) {
      return new Response(
        `<form><input type="hidden" name="csrfmiddlewaretoken" value="test-csrf-token"></form>`,
        { status: 200, headers: { "set-cookie": "csrftoken=test-csrf-cookie; Path=/" } },
      );
    }
    if (c.method === "POST" && c.url === `https://${CYBERSPACE}/guide_code`) {
      return new Response(JSON.stringify({ code }), { status: 200 });
    }
    throw new Error(`lookup.test: unexpected supplier call ${c.method} ${c.url}`);
  };
}

// ── Credentials phase ─────────────────────────────────────────────────────

test("credentials, single-game order: returns the stored login, no code, no network", async () => {
  await seedOrder("TESTORDER0001", [
    { title: "Test Game One", username: "test_acct_one", password: "test-pass-one" },
  ]);

  const { status, json } = await call({ orderId: "TESTORDER0001", phase: "credentials" });

  assert.equal(status, 200);
  assert.deepEqual(json.games, [
    { gameId: "og-TESTORDER0001-0", title: "Test Game One", username: "test_acct_one", password: "test-pass-one" },
  ]);
  // Legacy single-game mirror.
  assert.equal(json.username, "test_acct_one");
  assert.equal(json.password, "test-pass-one");
  assert.equal(json.code, undefined, "the credentials phase must never return a code");
  assert.equal(fetchCalls.length, 0);
  assert.equal(db.rows("code_access_log").length, 0);

  const rows = attempts();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "success");
  assert.equal(rows[0].order_id, "testorder0001", "bucket key is the normalised order id");
  assert.equal(rows[0].ip, BUYER_IP);
});

test("credentials, multi-game order: every game in position order, each with its own login", async () => {
  await seedOrder("TESTORDER0002", [
    { title: "Test Game A", username: "test_acct_a", password: "test-pass-a" },
    // A supplier-mapped line on a site with no credential resolver: the stored
    // row is shown and NO supplier request is made in this phase.
    {
      title: "Test Game B",
      username: "test_acct_b",
      password: "test-pass-b",
      supplierSite: CYBERSPACE,
      supplierOrderId: "TEST-SUP-0002",
    },
    { title: "Test Game C", username: "test_acct_c", password: "test-pass-c" },
  ]);

  const { status, json } = await call({ orderId: "  TESTORDER0002 ", phase: "credentials" });

  assert.equal(status, 200);
  assert.deepEqual(json.games, [
    { gameId: "og-TESTORDER0002-0", title: "Test Game A", username: "test_acct_a", password: "test-pass-a" },
    { gameId: "og-TESTORDER0002-1", title: "Test Game B", username: "test_acct_b", password: "test-pass-b" },
    { gameId: "og-TESTORDER0002-2", title: "Test Game C", username: "test_acct_c", password: "test-pass-c" },
  ]);
  assert.equal(json.username, "test_acct_a");
  assert.equal(json.password, "test-pass-a");
  assert.equal(fetchCalls.length, 0, "credentials phase must not contact a supplier for cyberspace");
  assert.equal(db.rows("supplier_code_log").length, 0, "no redemption spent");
});

test("credentials: a banned account's game is an unavailable card; the others are still served", async () => {
  await seedOrder("TESTORDER0003", [
    { title: "Banned Game", username: "test_acct_banned", password: "test-pass-banned", status: "banned" },
    { title: "Good Game", username: "test_acct_good", password: "test-pass-good" },
  ]);

  const { status, json } = await call({ orderId: "TESTORDER0003", phase: "credentials" });

  assert.equal(status, 200);
  assert.deepEqual(json.games, [
    { gameId: "og-TESTORDER0003-0", title: "Banned Game", unavailable: true },
    { gameId: "og-TESTORDER0003-1", title: "Good Game", username: "test_acct_good", password: "test-pass-good" },
  ]);
  // The legacy mirror is the first SERVEABLE game, never the banned one.
  assert.equal(json.username, "test_acct_good");
  assert.equal(json.password, "test-pass-good");
  const raw = JSON.stringify(json);
  assert.ok(!raw.includes("test_acct_banned") && !raw.includes("test-pass-banned"), "banned login leaked");
  assert.equal(attempts()[0].outcome, "success");
});

test("credentials: when every account is unavailable the order answers 403, recorded light", async () => {
  await seedOrder("TESTORDER0004", [
    { title: "Banned Game", username: "test_acct_banned", password: "test-pass-banned", status: "banned" },
    { title: "Recovering Game", username: "test_acct_rec", password: "test-pass-rec", status: "recovering" },
  ]);

  const { status, json } = await call({ orderId: "TESTORDER0004", phase: "credentials" });

  assert.equal(status, 403);
  assert.deepEqual(json, { error: UNAVAILABLE });
  assert.equal(attempts()[0].outcome, "unavailable");
});

// ── Unknown / malformed ───────────────────────────────────────────────────

test("unknown order id: generic 404, recorded as a heavy failure", async () => {
  await seedOrder("TESTORDER0005", [{ title: "G", username: "test_acct_5", password: "p5" }]);

  const { status, json } = await call({ orderId: "NO-SUCH-ORDER", phase: "credentials" });

  assert.equal(status, 404);
  assert.deepEqual(json, { error: NOT_FOUND });
  assert.equal(attempts()[0].outcome, "failure");
  assert.equal(fetchCalls.length, 0);
});

test("an unverified order answers exactly like an unknown one (no probing)", async () => {
  await seedOrder("TESTORDER0006", [{ title: "G", username: "test_acct_6", password: "p6" }], {
    verified: false,
  });

  const { status, json } = await call({ orderId: "TESTORDER0006", phase: "credentials" });

  assert.equal(status, 404);
  assert.deepEqual(json, { error: NOT_FOUND });
  assert.equal(attempts()[0].outcome, "failure");
});

test("non-string orderId: 400, limited on IP only, recorded as failure, order never resolved", async () => {
  await seedOrder("TESTORDER0007", [{ title: "G", username: "test_acct_7", password: "p7" }]);

  for (const orderId of [["TESTORDER0007"], 12345, { id: "TESTORDER0007" }]) {
    db.tables.lookup_attempts = [];
    const { status, json } = await call({ orderId, phase: "credentials" });
    assert.equal(status, 400, `orderId=${JSON.stringify(orderId)}`);
    assert.deepEqual(json, { error: "orderId must be a string" });
    const rows = attempts();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].order_id, null, "a malformed id must not create an order bucket");
    assert.equal(rows[0].outcome, "failure");
    assert.ok(!JSON.stringify(json).includes("test_acct_7"));
  }
});

test("missing orderId and a non-JSON body both answer 400", async () => {
  const missing = await call({ phase: "credentials" });
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.json, { error: "orderId is required" });

  const garbage = await call("this is not json");
  assert.equal(garbage.status, 400);
  assert.deepEqual(garbage.json, { error: "orderId is required" });
});

// ── Rate limits ───────────────────────────────────────────────────────────

test("per-order limit: exactly MAX_WEIGHTED_ATTEMPTS_PER_ORDER successful lookups fit", async () => {
  await seedOrder("TESTORDER0008", [{ title: "G", username: "test_acct_8", password: "p8" }]);
  seedAttempts(MAX_WEIGHTED_ATTEMPTS_PER_ORDER - 1, { order_id: "testorder0008", outcome: "success" });

  const last = await call({ orderId: "TESTORDER0008", phase: "credentials" });
  assert.equal(last.status, 200, "the limit-th attempt is still allowed");

  const over = await call({ orderId: "TESTORDER0008", phase: "credentials" });
  assert.equal(over.status, 429);
  assert.match(String(over.json.error), /Too many lookups for this order/);
  assert.equal(over.json.password, undefined);
  const retryAfter = Number(over.response.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 15 * 60, `Retry-After ${retryAfter}`);
  // The blocked attempt itself is recorded, heavy.
  const outcomes = attempts().map((r) => r.outcome);
  assert.equal(outcomes.at(-1), "blocked");
  assert.ok(!outcomes.includes("pending"), "every reserved row is settled");
});

test("per-order limit: the bucket is case- and space-insensitive", async () => {
  await seedOrder("TESTORDER0009", [{ title: "G", username: "test_acct_9", password: "p9" }]);
  seedAttempts(MAX_WEIGHTED_ATTEMPTS_PER_ORDER, { order_id: "testorder0009", outcome: "success" });

  const { status } = await call({ orderId: " TestOrder0009 ", phase: "credentials" });
  assert.equal(status, 429);
});

test("per-order limit: a multi-game order gets its scaled budget", async () => {
  await seedOrder("TESTORDER0010", [
    { title: "G1", username: "test_acct_10a", password: "p10a" },
    { title: "G2", username: "test_acct_10b", password: "p10b" },
  ]);
  // Over the one-game budget, under the two-game one.
  seedAttempts(MAX_WEIGHTED_ATTEMPTS_PER_ORDER, { order_id: "testorder0010", outcome: "success" });

  const { status } = await call({ orderId: "TESTORDER0010", phase: "credentials" });
  assert.equal(status, 200);
});

test("per-IP limit: failures count heavy and close the IP bucket", async () => {
  await seedOrder("TESTORDER0011", [{ title: "G", username: "test_acct_11", password: "p11" }]);
  // An enumeration sweep from one host: all different orders, all failures.
  const failures = Math.ceil(MAX_WEIGHTED_ATTEMPTS_PER_IP / FAILED_ATTEMPT_WEIGHT);
  for (let i = 0; i < failures; i++) {
    seedAttempts(1, { ip: BUYER_IP, order_id: `sweep-${i}`, outcome: "failure" });
  }

  const blocked = await call({ orderId: "TESTORDER0011", phase: "credentials" });
  assert.equal(blocked.status, 429);
  assert.match(String(blocked.json.error), /Too many attempts from your network/);
  assert.ok(Number(blocked.response.headers.get("retry-after")) >= 1);
  assert.equal(blocked.json.password, undefined);

  // A different IP on the same order is unaffected.
  const other = await call({ orderId: "TESTORDER0011", phase: "credentials" }, { ip: "192.0.2.77" });
  assert.equal(other.status, 200);
});

test("per-IP limit: a PARALLEL burst of unknown order ids gets no more than the sequential failure budget", async () => {
  // Every request reserves its row as "pending" before the check; the
  // per-IP bucket must score those at the failure weight, or a burst sees
  // only light rows and ~3x the documented budget gets through.
  const burst = 150;
  const results = await Promise.all(
    Array.from({ length: burst }, (_, i) =>
      call({ orderId: `NOSUCHORDER${String(i).padStart(4, "0")}`, phase: "credentials" }),
    ),
  );
  const passed = results.filter((r) => r.status !== 429).length;
  assert.ok(
    passed <= Math.ceil(MAX_WEIGHTED_ATTEMPTS_PER_IP / FAILED_ATTEMPT_WEIGHT),
    `${passed} of ${burst} parallel lookups got past the per-IP limiter`,
  );
});

test("x-api-secret bypasses the limiter and leaves no counters; a wrong secret does not", async () => {
  await seedOrder("TESTORDER0012", [{ title: "G", username: "test_acct_12", password: "p12" }]);
  seedAttempts(MAX_WEIGHTED_ATTEMPTS_PER_ORDER * 5, { order_id: "testorder0012", outcome: "failure" });
  const before = attempts().length;

  const exempt = await call(
    { orderId: "TESTORDER0012", phase: "credentials" },
    { headers: { "x-api-secret": API_SECRET } },
  );
  assert.equal(exempt.status, 200);
  assert.equal(exempt.json.username, "test_acct_12");
  assert.equal(attempts().length, before, "an exempt call must not write lookup_attempts");

  const wrong = await call(
    { orderId: "TESTORDER0012", phase: "credentials" },
    { headers: { "x-api-secret": `${API_SECRET}-wrong` } },
  );
  assert.equal(wrong.status, 429);
  assert.equal(attempts().length, before + 1);
});

// ── Code phase ────────────────────────────────────────────────────────────

test("TOTP code: minted offline from the account's seed, logged, no network", async () => {
  const seeded = await seedOrder("TESTORDER0013", [
    { title: "Totp Game", username: "test_acct_13", password: "test-pass-13" },
  ]);

  const t0 = Date.now() / 1000;
  const { status, json } = await call({ orderId: "TESTORDER0013" }); // phase omitted => "code"
  const t1 = Date.now() / 1000;

  assert.equal(status, 200);
  assert.equal(json.gameId, "og-TESTORDER0013-0");
  assert.equal(json.title, "Totp Game");
  assert.equal(json.username, "test_acct_13");
  assert.equal(json.password, "test-pass-13");
  assert.match(String(json.code), STEAM_ALPHABET);
  const expected = new Set([
    await generateSteamGuardCode(seeded.secrets[0], t0),
    await generateSteamGuardCode(seeded.secrets[0], t1),
  ]);
  assert.ok(expected.has(String(json.code)), "code must come from this account's own seed");
  assert.equal(json.codeChanged, null, "not a supplier code");
  assert.equal(fetchCalls.length, 0);
  assert.equal(db.rows("supplier_code_log").length, 0);

  const log = db.rows("code_access_log");
  assert.equal(log.length, 1);
  assert.equal(log[0].order_id, seeded.orderRowId);
  assert.equal(log[0].ip, BUYER_IP);
  assert.equal(attempts()[0].outcome, "success");
});

test("code phase never pairs a pinned username with a different stored account's password", async () => {
  await seedOrder("TESTORDER0018", [
    { title: "Pinned Game", username: "test_acct_18", password: "test-pass-18" },
  ]);

  // Pin equal to the stored account: unchanged, password echoed for legacy callers.
  const same = await call({ orderId: "TESTORDER0018", username: "test_acct_18" });
  assert.equal(same.status, 200);
  assert.equal(same.json.username, "test_acct_18");
  assert.equal(same.json.password, "test-pass-18");

  // A different pin (a pool member, or any string): the code is served for
  // the pin, but the stored row's password is not echoed next to it.
  const other = await call({ orderId: "TESTORDER0018", username: "test_pool_member_x" });
  assert.equal(other.status, 200);
  assert.equal(other.json.username, "test_pool_member_x");
  assert.equal(other.json.password, undefined);
  assert.ok(!("password" in other.json), "the key is absent, not null");
  assert.match(String(other.json.code), STEAM_ALPHABET);
});

test("code phase serves the game the buyer pressed; a gameId not on the order is 404", async () => {
  const seeded = await seedOrder("TESTORDER0014", [
    { title: "First", username: "test_acct_14a", password: "p14a" },
    { title: "Second", username: "test_acct_14b", password: "p14b" },
  ]);

  const second = await call({ orderId: "TESTORDER0014", gameId: seeded.gameIds[1] });
  assert.equal(second.status, 200);
  assert.equal(second.json.gameId, seeded.gameIds[1]);
  assert.equal(second.json.title, "Second");
  assert.equal(second.json.username, "test_acct_14b");

  const foreign = await call({ orderId: "TESTORDER0014", gameId: "og-SOME-OTHER-ORDER-0" });
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign.json, { error: NOT_FOUND });
});

test("code phase on a banned account: 403, no code minted", async () => {
  await seedOrder("TESTORDER0015", [
    { title: "Banned", username: "test_acct_15", password: "p15", status: "banned" },
  ]);
  const { status, json } = await call({ orderId: "TESTORDER0015" });
  assert.equal(status, 403);
  assert.deepEqual(json, { error: UNAVAILABLE });
  assert.equal(db.rows("code_access_log").length, 0);
  assert.equal(attempts()[0].outcome, "unavailable");
});

test("supplier code: fetched from the mapped site, ledgered by fingerprint, then served from cache", async () => {
  const seeded = await seedOrder("TESTORDER0016", [
    {
      title: "Supplier Game",
      username: "test_acct_16",
      password: "test-pass-16",
      supplierSite: CYBERSPACE,
      supplierOrderId: "TEST-SUP-0016",
    },
  ]);
  fetchHandler = cyberspaceStub("BCDFG");

  const first = await call({ orderId: "TESTORDER0016" });

  assert.equal(first.status, 200);
  assert.equal(first.json.code, "BCDFG");
  assert.equal(first.json.username, "test_acct_16");
  assert.equal(first.json.password, "test-pass-16");
  assert.equal(first.json.codeChanged, true, "first ever success counts as a change");

  const post = fetchCalls.find((c) => c.method === "POST");
  assert.ok(post, "the code endpoint was called");
  assert.deepEqual(JSON.parse(post.body ?? "{}"), { order_id: "TEST-SUP-0016", username: "test_acct_16" });
  assert.equal(post.headers.get("x-csrftoken"), "test-csrf-token");

  const ledger = db.rows("supplier_code_log");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].outcome, "success");
  assert.equal(ledger[0].order_id, seeded.orderRowId);
  assert.equal(ledger[0].supplier_order_id, "TEST-SUP-0016");
  assert.ok(!JSON.stringify(ledger[0]).includes("BCDFG"), "the raw code is never stored");

  // A second ordinary press inside the cache TTL spends nothing.
  const callsBefore = fetchCalls.length;
  const second = await call({ orderId: "TESTORDER0016" });
  assert.equal(second.status, 200);
  assert.equal(second.json.code, "BCDFG");
  assert.equal(second.json.codeChanged, null, "cache hit: no ledger comparison");
  assert.equal(fetchCalls.length, callsBefore, "cache hit must not reach the site");
  assert.equal(db.rows("supplier_code_log").length, 1, "cache hit must not be ledgered");
});

test("supplier code not ready: 409 with the log-in-first message, recorded light", async () => {
  await seedOrder("TESTORDER0017", [
    {
      title: "Supplier Game",
      username: "test_acct_17",
      password: "test-pass-17",
      supplierSite: CYBERSPACE,
      supplierOrderId: "TEST-SUP-0017",
    },
  ]);
  fetchHandler = cyberspaceStub("401"); // CODE NOT FOUND — nobody attempted the login yet

  const { status, json } = await call({ orderId: "TESTORDER0017" });
  assert.equal(status, 409);
  assert.match(String(json.error), /Log in to Steam first/);
  assert.equal(json.password, undefined);
  assert.equal(attempts()[0].outcome, "unavailable", "a waiting buyer must not burn the heavy budget");
  assert.equal(db.rows("supplier_code_log")[0].outcome, "not_ready");
});

test("refresh within the cooldown: 429 refreshDeferred with retryAfterSeconds, no supplier call", async () => {
  await seedOrder("TESTORDER0018", [
    {
      title: "Supplier Game",
      username: "test_acct_18",
      password: "test-pass-18",
      supplierSite: CYBERSPACE,
      supplierOrderId: "TEST-SUP-0018",
    },
  ]);
  // A real fetch on this supplier order 3 s ago.
  db.seed("supplier_code_log", [
    {
      supplier_site: CYBERSPACE,
      supplier_order_id: "TEST-SUP-0018",
      outcome: "success",
      fetched_at: new Date(Date.now() - 3_000).toISOString(),
    },
  ]);

  const { response, status, json } = await call({ orderId: "TESTORDER0018", refresh: true });

  assert.equal(status, 429);
  assert.equal(json.refreshDeferred, true);
  const wait = json.retryAfterSeconds as number;
  const cooldown = Math.ceil(REFRESH_COOLDOWN_MS / 1000);
  assert.ok(Number.isInteger(wait) && wait >= 1 && wait <= cooldown, `retryAfterSeconds ${wait}`);
  assert.ok(wait >= cooldown - 4, `about 12 s should remain, got ${wait}`);
  assert.equal(response.headers.get("retry-after"), String(wait));
  assert.match(String(json.error), new RegExp(`Wait ${wait} second`));
  assert.equal(json.code, undefined);
  assert.equal(json.password, undefined);
  assert.equal(fetchCalls.length, 0, "a refused refresh must not spend a redemption");
  assert.equal(attempts()[0].outcome, "unavailable");
});

test("refresh after the cooldown: honoured, bypasses the cache and reaches the site", async () => {
  await seedOrder("TESTORDER0019", [
    {
      title: "Supplier Game",
      username: "test_acct_19",
      password: "test-pass-19",
      supplierSite: CYBERSPACE,
      supplierOrderId: "TEST-SUP-0019",
    },
  ]);
  fetchHandler = cyberspaceStub("BCDFG");
  const first = await call({ orderId: "TESTORDER0019" });
  assert.equal(first.json.code, "BCDFG");
  // Age the ledger row past the cooldown (the real column defaults to now()).
  for (const row of db.rows("supplier_code_log")) {
    row.fetched_at = new Date(Date.now() - REFRESH_COOLDOWN_MS - 5_000).toISOString();
  }

  fetchHandler = cyberspaceStub("HJKMN");
  const refreshed = await call({ orderId: "TESTORDER0019", refresh: true });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.json.code, "HJKMN", "refresh must not be served the cached code");
  assert.equal(refreshed.json.codeChanged, true);
  assert.equal(db.rows("supplier_code_log").length, 2);
});

test("refresh on a TOTP account is never gated", async () => {
  await seedOrder("TESTORDER0020", [{ title: "Totp", username: "test_acct_20", password: "p20" }]);
  const a = await call({ orderId: "TESTORDER0020", refresh: true });
  const b = await call({ orderId: "TESTORDER0020", refresh: true });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.match(String(b.json.code), STEAM_ALPHABET);
  assert.equal(fetchCalls.length, 0);
});
