import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLAIM_LEASE_MS,
  claimLeaseActive,
  getValidAccessTokenWith,
  RefreshBusyError,
  uniqueClaimAt,
  type RefreshDeps,
  type StoredTokenRow,
} from "./shopee-token-refresh.ts";

const NOW = 1_800_000_000_000;

function harness(over: Partial<RefreshDeps> & { row?: StoredTokenRow } = {}) {
  let row: StoredTokenRow = over.row ?? {
    shopId: 7,
    accessToken: "old-access",
    refreshToken: "old-refresh",
    accessTokenExpiresAt: new Date(NOW + 5 * 60_000), // inside the 15-min buffer
    updatedAt: "2026-12-08T00:00:00.000000+00:00",
  };
  const calls = { refresh: 0, save: 0, releases: 0, logs: [] as string[] };
  const deps: RefreshDeps = {
    read: async () => row,
    claim: async (_shop, expected) => expected === row.updatedAt,
    release: async (_shop, claimAt, restoreTo) => {
      calls.releases += 1;
      if (row.updatedAt !== claimAt) return false;
      row = { ...row, updatedAt: restoreTo };
      return true;
    },
    refresh: async () => {
      calls.refresh += 1;
      return { accessToken: "new-access", refreshToken: "new-refresh", expireIn: 14400 };
    },
    save: async (shopId, accessToken, refreshToken) => {
      calls.save += 1;
      row = { ...row, shopId, accessToken, refreshToken, accessTokenExpiresAt: new Date(NOW + 4 * 3600_000) };
    },
    encrypt: async (p) => `enc(${p.length})`,
    sleep: async () => {},
    now: () => NOW,
    log: (l) => calls.logs.push(l),
    ...over,
  };
  return { deps, calls, setRow: (r: StoredTokenRow) => (row = r), getRow: () => row };
}

test("a token far from expiry is returned without refreshing", async () => {
  const { deps, calls } = harness({
    row: {
      shopId: 7,
      accessToken: "fresh",
      refreshToken: "r",
      accessTokenExpiresAt: new Date(NOW + 3 * 3600_000),
      updatedAt: "x",
    },
  });
  assert.equal(await getValidAccessTokenWith(deps), "fresh");
  assert.equal(calls.refresh, 0);
});

test("a failed save is retried, so a blip does not lose the rotated token", async () => {
  let failures = 0;
  const h = harness();
  const realSave = h.deps.save;
  h.deps.save = async (...args) => {
    if (failures < 2) {
      failures += 1;
      throw new Error("timeout");
    }
    return realSave(...args);
  };
  assert.equal(await getValidAccessTokenWith(h.deps), "new-access");
  assert.equal(h.getRow().refreshToken, "new-refresh");
});

test("if every save fails, the new pair is logged ENCRYPTED and it throws", async () => {
  const h = harness({
    save: async () => {
      throw new Error("db down");
    },
  });
  await assert.rejects(getValidAccessTokenWith(h.deps), /not saved/);
  assert.equal(h.calls.logs.length, 1);
  assert.match(h.calls.logs[0], /ACTION REQUIRED/);
  assert.match(h.calls.logs[0], /enc\(/);
  assert.doesNotMatch(h.calls.logs[0], /new-refresh|new-access/, "never plaintext in a log");
});

test("a caller that loses the claim does not refresh — it uses the winner's token", async () => {
  const h = harness();
  // Another request claimed and saved between our read and our claim.
  h.deps.claim = async () => {
    h.setRow({ ...h.getRow(), accessToken: "winner-access", updatedAt: "later" });
    return false;
  };
  assert.equal(await getValidAccessTokenWith(h.deps), "winner-access");
  assert.equal(h.calls.refresh, 0);
});

test("a loser keeps using the old token while it is still genuinely valid", async () => {
  const h = harness();
  // Another request claimed (moved updated_at) and is still refreshing.
  h.deps.claim = async () => {
    h.setRow({ ...h.getRow(), updatedAt: "claimed-by-other" });
    return false;
  };
  assert.equal(await getValidAccessTokenWith(h.deps), "old-access");
  assert.equal(h.calls.refresh, 0);
});

test("a loser facing an already-expired token waits, then gives up loudly", async () => {
  const h = harness({
    row: {
      shopId: 7,
      accessToken: "dead",
      refreshToken: "r",
      accessTokenExpiresAt: new Date(NOW - 1000),
      updatedAt: "x",
    },
  });
  h.deps.claim = async () => {
    // Another request's claim, made just now (its lease never lapses here:
    // the fake clock does not move).
    h.setRow({ ...h.getRow(), updatedAt: new Date(NOW).toISOString() });
    return false;
  };
  await assert.rejects(getValidAccessTokenWith(h.deps), /did not finish in time/);
  assert.equal(h.calls.refresh, 0);
});

test("if the claim guard matches nothing but nobody else moved the row, it still refreshes", async () => {
  // Fail-safe against a broken claim filter: never lock the shop out.
  const h = harness();
  h.deps.claim = async () => false;
  h.setRow({ ...h.getRow(), accessTokenExpiresAt: new Date(NOW - 1000) });
  assert.equal(await getValidAccessTokenWith(h.deps), "new-access");
  assert.equal(h.calls.refresh, 1);
  assert.equal(h.calls.logs.length, 1);
});

/* ── Lease (review 2026-12-08): a fresh claim locks other callers out ── */

test("a caller that reads AFTER another's claim does not claim or refresh again", async () => {
  // Two callers share one row. A claims (updated_at -> now) and its refresh
  // is still in flight when B reads. B must wait, not refresh with the same
  // single-use refresh token.
  let releaseA: () => void = () => {};
  const aRefreshGate = new Promise<void>((r) => (releaseA = r));
  let claims = 0;
  const h = harness({
    row: {
      shopId: 7,
      accessToken: "old-access",
      refreshToken: "old-refresh",
      accessTokenExpiresAt: new Date(NOW - 1000), // already expired: no old-token fallback
      updatedAt: "2026-12-08T00:00:00.000000+00:00",
    },
  });
  h.deps.claim = async (_shop, expected) => {
    if (expected !== h.getRow().updatedAt) return false;
    claims += 1;
    h.setRow({ ...h.getRow(), updatedAt: new Date(NOW).toISOString() });
    return true;
  };
  const realRefresh = h.deps.refresh;
  h.deps.refresh = async (...args) => {
    await aRefreshGate;
    return realRefresh(...args);
  };
  // B's first poll lets A's refresh finish.
  h.deps.sleep = async () => {
    releaseA();
    await new Promise((r) => setImmediate(r));
  };

  const a = getValidAccessTokenWith(h.deps);
  await new Promise((r) => setImmediate(r)); // A has claimed and is inside refresh
  const b = getValidAccessTokenWith(h.deps);

  assert.equal(await a, "new-access");
  assert.equal(await b, "new-access");
  assert.equal(claims, 1, "only one claim");
  assert.equal(h.calls.refresh, 1, "the refresh token is spent exactly once");
});

test("inside a fresh lease a still-valid old token is used at once", async () => {
  let claimed = false;
  const h = harness({
    row: {
      shopId: 7,
      accessToken: "old-access",
      refreshToken: "old-refresh",
      accessTokenExpiresAt: new Date(NOW + 5 * 60_000),
      updatedAt: new Date(NOW - 2000).toISOString(), // claimed 2 s ago
    },
    claim: async () => {
      claimed = true;
      return true;
    },
  });
  assert.equal(await getValidAccessTokenWith(h.deps), "old-access");
  assert.equal(claimed, false);
  assert.equal(h.calls.refresh, 0);
});

test("a lease older than CLAIM_LEASE_MS (dead winner) is claimed and refreshed", async () => {
  const h = harness({
    row: {
      shopId: 7,
      accessToken: "old-access",
      refreshToken: "old-refresh",
      accessTokenExpiresAt: new Date(NOW - 1000),
      updatedAt: new Date(NOW - CLAIM_LEASE_MS - 1000).toISOString(),
    },
  });
  assert.equal(await getValidAccessTokenWith(h.deps), "new-access");
  assert.equal(h.calls.refresh, 1);
});

test("claimLeaseActive ignores junk and far-future timestamps", () => {
  assert.equal(claimLeaseActive("x", NOW), false);
  assert.equal(claimLeaseActive(new Date(NOW - 1000).toISOString(), NOW), true);
  assert.equal(claimLeaseActive(new Date(NOW + 10 * 60_000).toISOString(), NOW), false);
  assert.equal(claimLeaseActive(new Date(NOW - CLAIM_LEASE_MS).toISOString(), NOW), false);
});

test("a loser waits out a slow refresh (several seconds) instead of failing", async () => {
  // The winner's refresh takes ~5 s; with a 500 ms poll the loser must still
  // be waiting when it lands.
  let polls = 0;
  const h = harness({
    row: {
      shopId: 7,
      accessToken: "dead",
      refreshToken: "r",
      accessTokenExpiresAt: new Date(NOW - 1000),
      updatedAt: new Date(NOW - 500).toISOString(), // someone else's fresh claim
    },
  });
  h.deps.sleep = async () => {
    polls += 1;
    if (polls === 10) h.setRow({ ...h.getRow(), accessToken: "winner-access" });
  };
  assert.equal(await getValidAccessTokenWith(h.deps), "winner-access");
  assert.equal(h.calls.refresh, 0);
});

/* ── Lease release and takeover (review 2026-12-08, second pass) ───────── */

function expiredRow(updatedAt: string): StoredTokenRow {
  return {
    shopId: 7,
    accessToken: "old-access",
    refreshToken: "old-refresh",
    accessTokenExpiresAt: new Date(NOW - 1000),
    updatedAt,
  };
}

/** A claim that really moves updated_at to the value the caller asked for. */
function realClaim(h: ReturnType<typeof harness>) {
  return async (_shop: number, expected: string, claimAt: string) => {
    if (expected !== h.getRow().updatedAt) return false;
    h.setRow({ ...h.getRow(), updatedAt: claimAt });
    return true;
  };
}

test("a refresh that throws releases the lease, so the next caller claims at once", async () => {
  const old = new Date(NOW - 3600_000).toISOString();
  const h = harness({ row: expiredRow(old) });
  h.deps.claim = realClaim(h);
  const realRefresh = h.deps.refresh;
  let first = true;
  h.deps.refresh = async (...args) => {
    if (first) {
      first = false;
      h.calls.refresh += 1;
      throw new Error("Shopee RefreshAccessToken failed: error_server");
    }
    return realRefresh(...args);
  };
  await assert.rejects(getValidAccessTokenWith(h.deps), /error_server/);
  assert.equal(h.getRow().updatedAt, old, "updated_at is put back: no lease held");
  assert.equal(h.calls.releases, 1);
  assert.ok(h.calls.logs.some((l) => l.includes("released")), "the failure is logged with its claim");

  // Second caller, same instant: no 15 s wait, it claims and refreshes.
  let slept = 0;
  h.deps.sleep = async () => {
    slept += 1;
  };
  assert.equal(await getValidAccessTokenWith(h.deps), "new-access");
  assert.equal(slept, 0);
  assert.equal(h.calls.refresh, 2);
});

test("a claim that throws (it may have applied) still releases its lease", async () => {
  const old = new Date(NOW - 3600_000).toISOString();
  const h = harness({ row: expiredRow(old) });
  h.deps.claim = async (_shop, _expected, claimAt) => {
    h.setRow({ ...h.getRow(), updatedAt: claimAt }); // applied in Postgres...
    throw new Error("socket hang up"); // ...but the answer was lost
  };
  await assert.rejects(getValidAccessTokenWith(h.deps), /socket hang up/);
  assert.equal(h.getRow().updatedAt, old);
  assert.equal(h.calls.refresh, 0);
});

test("a waiter takes over once a dead winner's lease lapses, instead of waiting out and throwing", async () => {
  let clock = NOW;
  // A winner claimed 20 s ago and died (never refreshed, never released).
  const h = harness({
    row: expiredRow(new Date(NOW - 20_000).toISOString()),
    now: () => clock,
  });
  h.deps.claim = realClaim(h);
  h.deps.sleep = async (ms) => {
    clock += ms;
  };
  assert.equal(await getValidAccessTokenWith(h.deps), "new-access");
  assert.equal(h.calls.refresh, 1);
  // It claimed as soon as the lease lapsed, not after the full wait.
  assert.ok(clock - NOW >= CLAIM_LEASE_MS - 20_000, "did not claim inside the lease");
  assert.ok(clock - NOW <= CLAIM_LEASE_MS - 20_000 + 1000, "claimed within a poll of the lapse");
});

test("the lease outlasts the refresh timeout plus the save retries, and a loser waits at least the timeout", async () => {
  const { REFRESH_TIMEOUT_MS, LOSER_WAIT_MS } = await import("./shopee-token-refresh.ts");
  assert.ok(REFRESH_TIMEOUT_MS >= 20_000, "a slow but completed refresh must not be thrown away");
  assert.ok(CLAIM_LEASE_MS >= REFRESH_TIMEOUT_MS + 1_250 + 5_000);
  assert.ok(LOSER_WAIT_MS >= REFRESH_TIMEOUT_MS);
});

/* ── Unique claimAt and staged release logs (review 2026-12-08, third pass) ── */

test("uniqueClaimAt adds three microsecond digits that Date.parse still reads", () => {
  const a = uniqueClaimAt(NOW, () => 0.1234);
  const b = uniqueClaimAt(NOW, () => 0.9999);
  const z = uniqueClaimAt(NOW, () => 0);
  assert.match(a, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
  assert.equal(a.slice(-4), "123Z");
  assert.equal(b.slice(-4), "999Z");
  assert.equal(z.slice(-4), "000Z");
  assert.notEqual(a, b, "two callers in one millisecond write different claims");
  assert.equal(Date.parse(a), NOW);
  assert.equal(claimLeaseActive(a, NOW), true);
});

test("a loser in the same millisecond whose claim throws does not release the winner's lease", async () => {
  // C and A both read the same expired row in the same millisecond. C claims
  // and its refresh is in flight; A's claim matched nothing but its request
  // threw on the way back, so A runs its release. A's release must not match
  // C's claim, or a third caller would refresh with the same single-use token.
  const old = new Date(NOW - 3600_000).toISOString();
  const h = harness({ row: expiredRow(old) });
  h.deps.claim = realClaim(h);
  let releaseC: () => void = () => {};
  const cGate = new Promise<void>((r) => (releaseC = r));
  const realRefresh = h.deps.refresh;
  h.deps.refresh = async (...args) => {
    await cGate;
    return realRefresh(...args);
  };

  const snapshot = h.getRow(); // what A read, before C claimed
  const realRandom = Math.random;
  const draws = [0.111, 0.222]; // C draws first, then A: different digits
  Math.random = () => draws.shift() ?? 0.5;
  try {
    const c = getValidAccessTokenWith(h.deps);
    await new Promise((r) => setImmediate(r)); // C has claimed and is inside refresh
    const cClaim = h.getRow().updatedAt;
    assert.notEqual(cClaim, old, "C holds the lease");
    assert.equal(Date.parse(cClaim), NOW);

    const aLogs: string[] = [];
    const aDeps: RefreshDeps = {
      ...h.deps,
      read: async () => snapshot,
      claim: async () => {
        throw new Error("socket hang up"); // matched nothing; the answer was lost
      },
      log: (l) => aLogs.push(l),
    };
    await assert.rejects(getValidAccessTokenWith(aDeps), /socket hang up/);
    assert.equal(h.getRow().updatedAt, cClaim, "C's lease survives A's release");
    assert.ok(aLogs.some((l) => l.includes("nothing to release")), aLogs.join("\n"));
    assert.ok(!aLogs.some((l) => l.includes("re-authorised")), "no refresh was sent on the claim stage");

    releaseC();
    assert.equal(await c, "new-access");
    assert.equal(h.calls.refresh, 1, "the refresh token is spent exactly once");
  } finally {
    Math.random = realRandom;
  }
});

test("a failed refresh logs 'released' with the re-authorise hint; a failed claim does not", async () => {
  const old = new Date(NOW - 3600_000).toISOString();
  const h = harness({ row: expiredRow(old) });
  h.deps.claim = realClaim(h);
  h.deps.refresh = async () => {
    throw new Error("timeout");
  };
  await assert.rejects(getValidAccessTokenWith(h.deps), /timeout/);
  const refreshLog = h.calls.logs.find((l) => l.includes("lease released"));
  assert.ok(refreshLog, h.calls.logs.join("\n"));
  assert.match(refreshLog, /re-authorised/);

  const h2 = harness({ row: expiredRow(old) });
  h2.deps.claim = async (_shop, _expected, claimAt) => {
    h2.setRow({ ...h2.getRow(), updatedAt: claimAt }); // applied...
    throw new Error("socket hang up"); // ...answer lost
  };
  await assert.rejects(getValidAccessTokenWith(h2.deps), /socket hang up/);
  const claimLog = h2.calls.logs.find((l) => l.includes("lease released"));
  assert.ok(claimLog, h2.calls.logs.join("\n"));
  assert.match(claimLog, /before any refresh was sent/);
  assert.doesNotMatch(claimLog, /re-authorised/);
});

/* ── force (the keep-alive sweep, merged from master 2026-12-14) ───────── */

test("force refreshes a token that is far from expiry, through the claim", async () => {
  const claims: string[] = [];
  const h = harness({
    row: {
      shopId: 9,
      accessToken: "fresh",
      refreshToken: "ageing-refresh",
      accessTokenExpiresAt: new Date(NOW + 3 * 3600_000),
      updatedAt: "2026-12-01T00:00:00.000000+00:00",
    },
  });
  const realClaim = h.deps.claim;
  h.deps.claim = async (shop, expected, claimAt) => {
    claims.push(claimAt);
    return realClaim(shop, expected, claimAt);
  };
  assert.equal(await getValidAccessTokenWith(h.deps, { force: true }), "new-access");
  assert.equal(claims.length, 1, "a forced refresh still claims first");
  assert.equal(h.calls.refresh, 1);
  assert.equal(h.getRow().refreshToken, "new-refresh");
});

test("without force the same fresh token is returned untouched", async () => {
  const h = harness({
    row: {
      shopId: 9,
      accessToken: "fresh",
      refreshToken: "ageing-refresh",
      accessTokenExpiresAt: new Date(NOW + 3 * 3600_000),
      updatedAt: "2026-12-01T00:00:00.000000+00:00",
    },
  });
  assert.equal(await getValidAccessTokenWith(h.deps), "fresh");
  assert.equal(h.calls.refresh, 0);
});

test("force does not refresh or wait while another caller holds the lease", async () => {
  const h = harness({
    row: {
      shopId: 9,
      accessToken: "old-access",
      refreshToken: "r",
      accessTokenExpiresAt: new Date(NOW - 1000),
      updatedAt: new Date(NOW - 2000).toISOString(), // claimed 2 s ago
    },
  });
  let slept = 0;
  h.deps.sleep = async () => {
    slept += 1;
  };
  await assert.rejects(getValidAccessTokenWith(h.deps, { force: true }), RefreshBusyError);
  assert.equal(h.calls.refresh, 0, "the single-use token is left to the lease holder");
  assert.equal(slept, 0, "a forced call never waits out someone else's lease");
});

test("force that loses the claim to another caller does not wait either", async () => {
  const h = harness({
    row: {
      shopId: 9,
      accessToken: "fresh",
      refreshToken: "r",
      accessTokenExpiresAt: new Date(NOW + 3 * 3600_000),
      updatedAt: "2026-12-01T00:00:00.000000+00:00",
    },
  });
  h.deps.claim = async () => {
    h.setRow({ ...h.getRow(), updatedAt: "claimed-by-other" });
    return false;
  };
  await assert.rejects(getValidAccessTokenWith(h.deps, { force: true }), RefreshBusyError);
  assert.equal(h.calls.refresh, 0);
});

test("a forced refresh that fails releases its lease like any other", async () => {
  const h = harness({
    row: {
      shopId: 9,
      accessToken: "fresh",
      refreshToken: "r",
      accessTokenExpiresAt: new Date(NOW + 3 * 3600_000),
      updatedAt: "2026-12-01T00:00:00.000000+00:00",
    },
    refresh: async () => {
      throw new Error("shopee 500");
    },
  });
  const before = h.getRow().updatedAt;
  await assert.rejects(getValidAccessTokenWith(h.deps, { force: true }), /shopee 500/);
  assert.equal(h.getRow().updatedAt, before, "lease given back");
  assert.equal(h.calls.releases, 1);
});
