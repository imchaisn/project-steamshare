import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLAIM_LEASE_MS,
  claimLeaseActive,
  getValidAccessTokenWith,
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
  const calls = { refresh: 0, save: 0, logs: [] as string[] };
  const deps: RefreshDeps = {
    read: async () => row,
    claim: async (_shop, expected) => expected === row.updatedAt,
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
    h.setRow({ ...h.getRow(), updatedAt: "claimed-by-other" });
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
