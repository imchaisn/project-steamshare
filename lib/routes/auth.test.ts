/**
 * Integration tests for the admin auth surface: POST /api/auth/login,
 * POST /api/auth/logout and proxy.ts (the Next 16 "proxy", formerly
 * middleware). The handlers are imported directly and called with a
 * constructed Request / NextRequest.
 *
 * No network: global fetch is replaced with a function that fails the test,
 * the Supabase admin client module is replaced with a stub that throws, and
 * lib/login-throttle.ts is pointed at the in-memory FakeSupabase through its
 * test seam (__setLoginThrottleClientForTests).
 *
 * `node --test --experimental-strip-types` cannot resolve the `@/` alias or
 * extensionless imports the route files use, so a module resolve hook is
 * registered below BEFORE the routes are loaded with dynamic import().
 * (Static imports are linked before any module code runs, hence dynamic.)
 *
 * Every secret here is a throwaway test value; .env.local values are
 * overridden before any handler runs.
 */
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FakeSupabase } from "../testing/fake-supabase.ts";

/* ── Module resolution for the app's `@/` alias ───────────────────────── */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SUPABASE_STUB =
  "data:text/javascript," +
  encodeURIComponent(
    "export function createAdminClient(){throw new Error('auth.test: live Supabase client blocked in tests')}",
  );

function firstExisting(base: string): string | null {
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

type ResolveResult = { url: string; shortCircuit?: boolean; format?: string };
type NextResolve = (specifier: string, context?: unknown) => ResolveResult;
type RegisterHooks = (hooks: {
  resolve: (specifier: string, context: { parentURL?: string }, next: NextResolve) => ResolveResult;
}) => void;

const registerHooks = (nodeModule as unknown as { registerHooks?: RegisterHooks }).registerHooks;
if (!registerHooks) throw new Error("auth.test needs node:module registerHooks (Node >= 22.15)");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/utils/supabase/admin") {
      return { url: SUPABASE_STUB, shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const hit = firstExisting(ROOT + specifier.slice(2));
      if (!hit) throw new Error(`auth.test resolver: cannot find ${specifier}`);
      return { url: pathToFileURL(hit).href, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      // Extensionless relative imports inside the app (e.g. "./rate-limit-constants")
      // and extensionless package subpaths (e.g. "next/server").
      const parent = context.parentURL ?? "";
      if (specifier.startsWith(".") && parent.startsWith("file:") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        const hit = firstExisting(fileURLToPath(new URL(specifier, parent)));
        if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
      }
      if (!specifier.startsWith(".") && !specifier.startsWith("node:") && !/\.[cm]?js$/.test(specifier)) {
        try {
          return nextResolve(`${specifier}.js`, context);
        } catch {
          /* fall through to the original error */
        }
      }
      throw err;
    }
  },
});

/* ── Environment and network guard ────────────────────────────────────── */

const AUTH_SECRET = "test-auth-secret-not-real";
const PASSWORD = "test-dashboard-password-not-real";
const API_SECRET = "test-api-secret-not-real";

const savedEnv = {
  AUTH_SECRET: process.env.AUTH_SECRET,
  DASHBOARD_PASSWORD: process.env.DASHBOARD_PASSWORD,
  API_SECRET: process.env.API_SECRET,
  KNOWN_DEVICE_GENERATION: process.env.KNOWN_DEVICE_GENERATION,
};
process.env.AUTH_SECRET = AUTH_SECRET;
process.env.DASHBOARD_PASSWORD = PASSWORD;
process.env.API_SECRET = API_SECRET;
delete process.env.KNOWN_DEVICE_GENERATION;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`auth.test: unexpected network call to ${String(input)}`);
}) as typeof fetch;

after(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/* ── Load the code under test (after the hook is in place) ────────────── */

const loginRoute = await import("@/app/api/auth/login/route");
const logoutRoute = await import("@/app/api/auth/logout/route");
const proxyMod = await import("@/proxy");
const throttle = await import("@/lib/login-throttle");
const auth = await import("@/lib/auth");
const { NextRequest } = await import("next/server");

const {
  COOKIE_NAME,
  COOKIE_MAX_AGE,
  KNOWN_DEVICE_COOKIE,
  signSession,
  signKnownDevice,
  verifySession,
  verifyKnownDevice,
} = auth;
const {
  LOGIN_MAX_FAILURES_PER_IP,
  LOGIN_MAX_FAILURES_GLOBAL,
  LOGIN_MAX_FAILURES_DEVICE,
  LOGIN_GLOBAL_BUCKET,
  LOGIN_DEVICE_BUCKET,
  __setLoginThrottleClientForTests,
} = throttle;

let db: FakeSupabase;
beforeEach(() => {
  db = new FakeSupabase();
  __setLoginThrottleClientForTests(db);
});
after(() => __setLoginThrottleClientForTests(null));

/* ── Helpers ──────────────────────────────────────────────────────────── */

const ORIGIN = "https://shop.test";
const DAY_MS = 24 * 60 * 60 * 1000;

function loginRequest(opts: {
  password?: unknown;
  rawBody?: string;
  ip?: string;
  knownDevice?: string;
  apiSecret?: string;
}): Request {
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("x-forwarded-for", opts.ip ?? "203.0.113.10");
  if (opts.knownDevice !== undefined) headers.set("cookie", `${KNOWN_DEVICE_COOKIE}=${opts.knownDevice}`);
  if (opts.apiSecret !== undefined) headers.set("x-api-secret", opts.apiSecret);
  const body = opts.rawBody ?? JSON.stringify({ password: opts.password });
  return new Request(`${ORIGIN}/api/auth/login`, { method: "POST", headers, body });
}

interface ParsedCookie {
  name: string;
  value: string;
  attrs: Record<string, string>;
}

function setCookies(res: Response): ParsedCookie[] {
  return res.headers.getSetCookie().map((line) => {
    const [pair, ...rest] = line.split(";");
    const eq = pair.indexOf("=");
    const attrs: Record<string, string> = {};
    for (const a of rest) {
      const i = a.indexOf("=");
      const key = (i === -1 ? a : a.slice(0, i)).trim().toLowerCase();
      attrs[key] = i === -1 ? "" : a.slice(i + 1).trim();
    }
    return {
      name: pair.slice(0, eq).trim(),
      value: decodeURIComponent(pair.slice(eq + 1).trim()),
      attrs,
    };
  });
}

function cookie(res: Response, name: string): ParsedCookie | undefined {
  return setCookies(res).find((c) => c.name === name);
}

function failures(bucket: string): number {
  return db.rows("lookup_attempts").filter((r) => r.ip === bucket && r.outcome === "failure").length;
}

function seedFailures(bucket: string, n: number): void {
  const now = new Date().toISOString();
  db.seed(
    "lookup_attempts",
    Array.from({ length: n }, () => ({ ip: bucket, order_id: null, outcome: "failure", created_at: now })),
  );
}

async function wrongLogins(n: number, ip: string): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) {
    statuses.push((await loginRoute.POST(loginRequest({ password: `wrong-${i}`, ip }))).status);
  }
  return statuses;
}

function proxyRequest(path: string, opts: { method?: string; session?: string; apiSecret?: string } = {}) {
  const headers = new Headers();
  if (opts.session !== undefined) headers.set("cookie", `${COOKIE_NAME}=${opts.session}`);
  if (opts.apiSecret !== undefined) headers.set("x-api-secret", opts.apiSecret);
  return new NextRequest(`${ORIGIN}${path}`, { method: opts.method ?? "GET", headers });
}

function isNext(res: Response): boolean {
  return res.headers.get("x-middleware-next") === "1";
}

function redirectTarget(res: Response): URL | null {
  const loc = res.headers.get("location");
  return loc ? new URL(loc) : null;
}

function assertRedirectedToLogin(res: Response, fromPath: string): void {
  assert.equal(isNext(res), false, "request must not pass through");
  assert.ok(res.status === 307 || res.status === 302 || res.status === 303, `status ${res.status}`);
  const target = redirectTarget(res);
  assert.ok(target, "redirect has a location");
  assert.equal(target.pathname, "/admin/login");
  assert.equal(target.searchParams.get("next"), fromPath);
}

/* ── POST /api/auth/login ─────────────────────────────────────────────── */

test("login: correct password sets a valid session cookie and a known-device cookie", async () => {
  const res = await loginRoute.POST(loginRequest({ password: PASSWORD }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true });

  const session = cookie(res, COOKIE_NAME);
  assert.ok(session, "session cookie set");
  assert.equal(await verifySession(session.value, AUTH_SECRET), true);
  assert.ok("httponly" in session.attrs);
  assert.equal(session.attrs.path, "/");
  assert.equal(session.attrs.samesite?.toLowerCase(), "lax");
  assert.equal(Number(session.attrs["max-age"]), COOKIE_MAX_AGE);

  const kd = cookie(res, KNOWN_DEVICE_COOKIE);
  assert.ok(kd, "known-device cookie set");
  assert.equal(await verifyKnownDevice(kd.value, AUTH_SECRET), true);
  assert.ok("httponly" in kd.attrs);
  assert.equal(kd.attrs.path, "/api/auth");
  assert.equal(kd.attrs.samesite?.toLowerCase(), "strict");
  // The marker is not a session.
  assert.equal(await verifySession(kd.value, AUTH_SECRET), false);

  // A correct password leaves no failure rows behind.
  assert.equal(db.rows("lookup_attempts").length, 0);
});

test("login: wrong password is 401, sets no cookie, and counts in the per-IP and global buckets", async () => {
  const res = await loginRoute.POST(loginRequest({ password: "nope", ip: "198.51.100.7" }));
  assert.equal(res.status, 401);
  assert.equal(setCookies(res).length, 0);
  assert.equal(failures("login:198.51.100.7"), 1);
  assert.equal(failures(LOGIN_GLOBAL_BUCKET), 1);
  assert.equal(failures(LOGIN_DEVICE_BUCKET), 0);
});

test("login: missing, empty, non-string and malformed passwords are 401 and counted", async () => {
  const ip = "198.51.100.8";
  const bodies = [
    loginRequest({ ip, rawBody: "{}" }),
    loginRequest({ ip, password: "" }),
    loginRequest({ ip, password: 12345 }),
    loginRequest({ ip, password: [PASSWORD] }),
    loginRequest({ ip, rawBody: "not json" }),
  ];
  for (const req of bodies) {
    const res = await loginRoute.POST(req);
    assert.equal(res.status, 401);
    assert.equal(setCookies(res).length, 0);
  }
  assert.equal(failures(`login:${ip}`), bodies.length);
});

test("login: per-IP cap — 10 failures pass, the 11th attempt is 429, even with the right password", async () => {
  const ip = "198.51.100.20";
  const statuses = await wrongLogins(LOGIN_MAX_FAILURES_PER_IP, ip);
  assert.deepEqual(statuses, Array(LOGIN_MAX_FAILURES_PER_IP).fill(401));
  assert.equal(failures(`login:${ip}`), LOGIN_MAX_FAILURES_PER_IP);

  const blocked = await loginRoute.POST(loginRequest({ password: PASSWORD, ip }));
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "900");
  assert.equal(setCookies(blocked).length, 0);
  // A blocked attempt is not a guess: it leaves no rows.
  assert.equal(failures(`login:${ip}`), LOGIN_MAX_FAILURES_PER_IP);

  // Another address is unaffected.
  const other = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "198.51.100.21" }));
  assert.equal(other.status, 200);
});

test("login: a parallel burst from one IP gets at most 10 password checks", async () => {
  const ip = "198.51.100.23";
  const burst = await Promise.all(
    Array.from({ length: 25 }, (_, i) => loginRoute.POST(loginRequest({ password: `burst-${i}`, ip }))),
  );
  const statuses = burst.map((r) => r.status);
  assert.ok(statuses.every((s) => s === 401 || s === 429), statuses.join(","));
  assert.ok(statuses.filter((s) => s === 401).length <= LOGIN_MAX_FAILURES_PER_IP, statuses.join(","));
  assert.ok(failures(`login:${ip}`) <= LOGIN_MAX_FAILURES_PER_IP);
});

test("login: per-IP cap ignores failures older than the 15-minute window", async () => {
  const ip = "198.51.100.22";
  const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  db.seed(
    "lookup_attempts",
    Array.from({ length: LOGIN_MAX_FAILURES_PER_IP }, () => ({
      ip: `login:${ip}`,
      order_id: null,
      outcome: "failure",
      created_at: old,
    })),
  );
  const res = await loginRoute.POST(loginRequest({ password: PASSWORD, ip }));
  assert.equal(res.status, 200);
});

test("login: IPv6 addresses in one /64 share a per-IP bucket", async () => {
  for (let i = 0; i < LOGIN_MAX_FAILURES_PER_IP; i++) {
    const res = await loginRoute.POST(loginRequest({ password: "bad", ip: `2001:db8:1:2::${(i + 1).toString(16)}` }));
    assert.equal(res.status, 401);
  }
  const res = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "2001:db8:1:2:ffff::9" }));
  assert.equal(res.status, 429);
});

test("login: global cap — 100 failures across all IPs blocks a new untrusted IP, right password included", async () => {
  seedFailures(LOGIN_GLOBAL_BUCKET, LOGIN_MAX_FAILURES_GLOBAL - 1);
  // The 100th failure still gets through (and is counted)...
  const last = await loginRoute.POST(loginRequest({ password: "bad", ip: "192.0.2.1" }));
  assert.equal(last.status, 401);
  assert.equal(failures(LOGIN_GLOBAL_BUCKET), LOGIN_MAX_FAILURES_GLOBAL);
  // ...then everyone untrusted is blocked.
  const blocked = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.2" }));
  assert.equal(blocked.status, 429);
  assert.equal(setCookies(blocked).length, 0);
  assert.equal(failures(LOGIN_GLOBAL_BUCKET), LOGIN_MAX_FAILURES_GLOBAL);
});

test("login: a valid known-device cookie escapes a full global bucket and logs in", async () => {
  seedFailures(LOGIN_GLOBAL_BUCKET, LOGIN_MAX_FAILURES_GLOBAL);
  const marker = await signKnownDevice(AUTH_SECRET);
  const res = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.3", knownDevice: marker }));
  assert.equal(res.status, 200);
  assert.ok(cookie(res, COOKIE_NAME));
});

test("login: known-device failures count in login:kd, not the global bucket", async () => {
  const marker = await signKnownDevice(AUTH_SECRET);
  const res = await loginRoute.POST(loginRequest({ password: "bad", ip: "192.0.2.4", knownDevice: marker }));
  assert.equal(res.status, 401);
  assert.equal(failures(LOGIN_DEVICE_BUCKET), 1);
  assert.equal(failures(LOGIN_GLOBAL_BUCKET), 0);
  assert.equal(failures("login:192.0.2.4"), 1);
});

test("login: known-device bucket caps at 20 — the 21st attempt is 429", async () => {
  const marker = await signKnownDevice(AUTH_SECRET);
  seedFailures(LOGIN_DEVICE_BUCKET, LOGIN_MAX_FAILURES_DEVICE - 1);
  const twentieth = await loginRoute.POST(loginRequest({ password: "bad", ip: "192.0.2.5", knownDevice: marker }));
  assert.equal(twentieth.status, 401);
  assert.equal(failures(LOGIN_DEVICE_BUCKET), LOGIN_MAX_FAILURES_DEVICE);

  const blocked = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.6", knownDevice: marker }));
  assert.equal(blocked.status, 429);
  // A full device bucket does not touch untrusted callers.
  const untrusted = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.7" }));
  assert.equal(untrusted.status, 200);
});

test("login: a forged, wrong-secret or expired known-device cookie is treated as untrusted", async () => {
  seedFailures(LOGIN_GLOBAL_BUCKET, LOGIN_MAX_FAILURES_GLOBAL);
  const forged = [
    "kd1.123.deadbeef",
    await signKnownDevice("some-other-secret"),
    await signKnownDevice(AUTH_SECRET, Date.now() - 31 * DAY_MS),
    await signSession(AUTH_SECRET), // a session value is not a marker
  ];
  for (const value of forged) {
    const res = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.8", knownDevice: value }));
    assert.equal(res.status, 429, `marker ${value.slice(0, 12)}… must not escape the global cap`);
  }
});

test("login: x-api-secret skips both shared caps", async () => {
  seedFailures(LOGIN_GLOBAL_BUCKET, LOGIN_MAX_FAILURES_GLOBAL + 5);
  seedFailures(LOGIN_DEVICE_BUCKET, LOGIN_MAX_FAILURES_DEVICE + 5);
  const res = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.9", apiSecret: API_SECRET }));
  assert.equal(res.status, 200);
  assert.ok(cookie(res, COOKIE_NAME));
});

test("login: x-api-secret callers are still held to the per-IP cap", async () => {
  seedFailures("login:192.0.2.10", LOGIN_MAX_FAILURES_PER_IP);
  const res = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.10", apiSecret: API_SECRET }));
  assert.equal(res.status, 429);
});

test("login: a wrong x-api-secret earns no bypass", async () => {
  seedFailures(LOGIN_GLOBAL_BUCKET, LOGIN_MAX_FAILURES_GLOBAL);
  const res = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.11", apiSecret: "guess" }));
  assert.equal(res.status, 429);
});

test("login: a database outage fails open — the password check still decides", async () => {
  const broken = new FakeSupabase({ failWhen: () => ({ code: "XX000", message: "db down" }) });
  __setLoginThrottleClientForTests(broken);
  const bad = await loginRoute.POST(loginRequest({ password: "bad", ip: "192.0.2.12" }));
  assert.equal(bad.status, 401);
  const good = await loginRoute.POST(loginRequest({ password: PASSWORD, ip: "192.0.2.12" }));
  assert.equal(good.status, 200);
  assert.ok(cookie(good, COOKIE_NAME));
});

test("login: no DASHBOARD_PASSWORD configured means no password works", async () => {
  delete process.env.DASHBOARD_PASSWORD;
  try {
    const res = await loginRoute.POST(loginRequest({ password: PASSWORD }));
    assert.equal(res.status, 401);
    assert.equal(setCookies(res).length, 0);
  } finally {
    process.env.DASHBOARD_PASSWORD = PASSWORD;
  }
});

/* ── POST /api/auth/logout ────────────────────────────────────────────── */

function logoutRequest(headers: Record<string, string>): Request {
  return new Request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers });
}

function assertBothCleared(res: Response): void {
  const s = cookie(res, COOKIE_NAME);
  assert.ok(s, "session cookie cleared");
  assert.equal(s.value, "");
  assert.equal(Number(s.attrs["max-age"]), 0);
  assert.equal(s.attrs.path, "/");

  const kd = cookie(res, KNOWN_DEVICE_COOKIE);
  assert.ok(kd, "known-device cookie cleared");
  assert.equal(kd.value, "");
  assert.equal(Number(kd.attrs["max-age"]), 0);
  // Must match the path it was set on, or the browser keeps it.
  assert.equal(kd.attrs.path, "/api/auth");
}

test("logout: a same-origin request clears the session and the known-device cookie", async () => {
  const res = await logoutRoute.POST(logoutRequest({ "sec-fetch-site": "same-origin", cookie: `${COOKIE_NAME}=x` }));
  assert.equal(res.status, 200);
  assertBothCleared(res);
});

test("logout: same-origin by Origin header (no Sec-Fetch-Site) is accepted", async () => {
  const res = await logoutRoute.POST(logoutRequest({ origin: ORIGIN, host: "shop.test" }));
  assert.equal(res.status, 200);
  assertBothCleared(res);
});

test("logout: a non-browser request (no Origin, no Sec-Fetch-Site) is accepted", async () => {
  const res = await logoutRoute.POST(logoutRequest({}));
  assert.equal(res.status, 200);
  assertBothCleared(res);
});

test("logout: cross-site requests are refused and clear nothing", async () => {
  const cases: Record<string, string>[] = [
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { origin: "https://evil.example", host: "shop.test" },
    { origin: "null" },
  ];
  for (const headers of cases) {
    const res = await logoutRoute.POST(logoutRequest(headers));
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.equal(setCookies(res).length, 0, JSON.stringify(headers));
  }
});

/* ── proxy.ts ─────────────────────────────────────────────────────────── */

test("proxy: /admin and /api/admin without a session redirect to the login page", async () => {
  for (const path of ["/admin", "/admin/orders", "/api/admin/accounts/reveal", "/api/admin/orders"]) {
    const res = await proxyMod.proxy(proxyRequest(path));
    assertRedirectedToLogin(res, path);
    assert.equal(cookie(res, KNOWN_DEVICE_COOKIE), undefined);
  }
});

test("proxy: a tampered, wrong-secret or garbage session cookie is rejected", async () => {
  const good = await signSession(AUTH_SECRET);
  const tampered = good.slice(0, -1) + (good.endsWith("0") ? "1" : "0");
  const bad = [tampered, await signSession("another-secret"), "v1.123", "garbage", ""];
  for (const session of bad) {
    const res = await proxyMod.proxy(proxyRequest("/api/admin/accounts/reveal", { session }));
    assertRedirectedToLogin(res, "/api/admin/accounts/reveal");
  }
});

test("proxy: a known-device marker is not a session", async () => {
  const marker = await signKnownDevice(AUTH_SECRET);
  const res = await proxyMod.proxy(proxyRequest("/admin", { session: marker }));
  assertRedirectedToLogin(res, "/admin");
});

test("proxy: a session older than 30 days is rejected; a 29-day-old one passes", async () => {
  const expired = await signSession(AUTH_SECRET, Date.now() - (COOKIE_MAX_AGE * 1000 + 60_000));
  const res = await proxyMod.proxy(proxyRequest("/api/admin/orders", { session: expired }));
  assertRedirectedToLogin(res, "/api/admin/orders");

  const fresh = await signSession(AUTH_SECRET, Date.now() - 29 * DAY_MS);
  const ok = await proxyMod.proxy(proxyRequest("/api/admin/orders", { session: fresh }));
  assert.equal(isNext(ok), true);
});

test("proxy: a session dated well in the future is rejected", async () => {
  const future = await signSession(AUTH_SECRET, Date.now() + 60 * 60 * 1000);
  const res = await proxyMod.proxy(proxyRequest("/admin", { session: future }));
  assertRedirectedToLogin(res, "/admin");
});

test("proxy: GET /admin with a valid session passes and refreshes the known-device cookie", async () => {
  const session = await signSession(AUTH_SECRET);
  for (const path of ["/admin", "/admin/orders"]) {
    const res = await proxyMod.proxy(proxyRequest(path, { session }));
    assert.equal(isNext(res), true, path);
    const kd = cookie(res, KNOWN_DEVICE_COOKIE);
    assert.ok(kd, `${path}: known-device cookie re-issued`);
    assert.equal(await verifyKnownDevice(kd.value, AUTH_SECRET), true);
    assert.equal(kd.attrs.path, "/api/auth");
    assert.equal(kd.attrs.samesite?.toLowerCase(), "strict");
    assert.ok("httponly" in kd.attrs);
  }
});

test("proxy: API calls and non-GET admin requests with a session pass but do not collect a marker", async () => {
  const session = await signSession(AUTH_SECRET);
  const api = await proxyMod.proxy(proxyRequest("/api/admin/orders", { session }));
  assert.equal(isNext(api), true);
  assert.equal(cookie(api, KNOWN_DEVICE_COOKIE), undefined);

  const post = await proxyMod.proxy(proxyRequest("/admin", { session, method: "POST" }));
  assert.equal(isNext(post), true);
  assert.equal(cookie(post, KNOWN_DEVICE_COOKIE), undefined);
});

test("proxy: a valid x-api-secret passes admin routes without a session and without a marker", async () => {
  for (const path of ["/api/admin/accounts/reveal", "/admin"]) {
    const res = await proxyMod.proxy(proxyRequest(path, { apiSecret: API_SECRET }));
    assert.equal(isNext(res), true, path);
    assert.equal(cookie(res, KNOWN_DEVICE_COOKIE), undefined);
  }
  const wrong = await proxyMod.proxy(proxyRequest("/api/admin/accounts/reveal", { apiSecret: "guess" }));
  assertRedirectedToLogin(wrong, "/api/admin/accounts/reveal");
});

test("proxy: with AUTH_SECRET unset no session is accepted", async () => {
  const session = await signSession(AUTH_SECRET);
  delete process.env.AUTH_SECRET;
  try {
    const res = await proxyMod.proxy(proxyRequest("/admin", { session }));
    assertRedirectedToLogin(res, "/admin");
  } finally {
    process.env.AUTH_SECRET = AUTH_SECRET;
  }
});

test("proxy: public paths pass without a session", async () => {
  for (const path of ["/", "/admin/login", "/api/auth/login", "/api/auth/logout", "/api/lookup", "/games", "/api/health"]) {
    const res = await proxyMod.proxy(proxyRequest(path));
    assert.equal(isNext(res), true, path);
  }
});
