import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createGiftcardStore,
  deliverOnce,
  handleGiftcardItems,
  processGiftcardOrder,
  resendGiftcardOrder,
  safeDetail,
  shipOnce,
  voidGiftcardOrderOnce,
  type GiftcardDeps,
  type GiftcardLineRow,
  type GiftcardOrderRow,
  type GiftcardStore,
  type LatchKind,
  type SendResult,
  type ShipResult,
} from "./giftcard-orders.ts";
import type { GiftApiFailure, GiftLine, IssueResult, RedeemedCode, VoidResult } from "./unpackcard-giftcards.ts";

// The route cannot be imported by bare `node --test` (next/server, the `@/`
// alias), so the decisions it makes live in lib/giftcard-orders.ts and are
// driven here through an in-memory store and fakes. What this proves: the
// split, the CLAIM -> SEND -> KEEP-OR-RELEASE latch, the ACK/NACK decision,
// idempotency across retries and concurrent pushes, and that no code is ever
// stored or logged. What it cannot prove: that Postgres really serialises the
// conditional update (the fake does, by construction) or that Shopee and
// UnpackCard behave as the fakes do. See the report for what was not run.

// These switches are read from process.env, and `npm test` loads .env.local
// (--env-file-if-exists), so pin them: an owner's local SHOPEE_RECEIPT_NUDGE=false
// or SHOPEE_AUTO_SHIP=true must not flip what the Resend tests expect.
process.env.SHOPEE_RECEIPT_NUDGE = "true";
delete process.env.SHOPEE_AUTO_SHIP;

const ORDER = "261211ABCDEFGH";
const AT = "2026-12-11T08:00:00.000Z";

// ── Deterministic "derived" codes: same (order, line, unit) -> same code ──

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function derive(order: string, line: string, unit: number): string {
  let h = 2166136261;
  for (const ch of `${order}|${line}|${unit}`) {
    h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  }
  let s = "";
  let x = h;
  for (let i = 0; i < 12; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    s += ALPHABET[(x >>> 16) % 32];
  }
  return `UNPK-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

function failure(over: Partial<GiftApiFailure> & Pick<GiftApiFailure, "kind">): GiftApiFailure {
  return { ok: false, status: null, ambiguous: false, retryable: false, detail: `fake ${over.kind}`, ...over };
}

// ── In-memory store with real latch semantics ─────────────────────────────

class FakeStore implements GiftcardStore {
  orders = new Map<string, GiftcardOrderRow>();
  lines = new Map<string, GiftcardLineRow[]>();
  listings = new Map<string, number>();
  gameOrders = new Set<string>();
  failOn: Partial<Record<keyof GiftcardStore, boolean>> = {};

  private guard(name: keyof GiftcardStore) {
    if (this.failOn[name]) throw new Error(`fake ${name} failure`);
  }

  async readListings(itemIds: number[]) {
    this.guard("readListings");
    const out = new Map<string, number>();
    for (const [k, v] of this.listings) if (itemIds.includes(Number(k.split(":")[0]))) out.set(k, v);
    return out;
  }

  async recordOrder(order: { orderSn: string; buyerUserId: number | null; shopId: number | null }, lines: GiftLine[]) {
    this.guard("recordOrder");
    if (!this.orders.has(order.orderSn)) {
      this.orders.set(order.orderSn, {
        order_sn: order.orderSn,
        buyer_user_id: order.buyerUserId,
        shop_id: order.shopId,
        delivered_at: null,
        delivery_attempts: 0,
        delivery_error: null,
        shipped_at: null,
        ship_attempts: 0,
        ship_error: null,
        voided_at: null,
        created_at: AT,
      });
      this.lines.set(
        order.orderSn,
        lines.map((l) => ({
          order_sn: order.orderSn,
          line: l.line,
          item_id: l.itemId,
          model_id: l.modelId,
          coins: l.coins,
          quantity: l.quantity,
          codes_issued_at: null,
          issue_error: null,
        })),
      );
    }
  }

  async readOrder(orderSn: string) {
    this.guard("readOrder");
    const order = this.orders.get(orderSn);
    if (!order) return null;
    return { order: { ...order }, lines: (this.lines.get(orderSn) ?? []).map((l) => ({ ...l })) };
  }

  async markLineIssued(orderSn: string, line: string) {
    const l = this.lines.get(orderSn)?.find((x) => x.line === line);
    if (l) {
      l.codes_issued_at = AT;
      l.issue_error = null;
    }
  }

  async recordIssueError(orderSn: string, line: string, detail: string) {
    const l = this.lines.get(orderSn)?.find((x) => x.line === line);
    if (l) l.issue_error = detail;
  }

  private cols(kind: LatchKind) {
    return kind === "delivery"
      ? ({ at: "delivered_at", attempts: "delivery_attempts", error: "delivery_error" } as const)
      : kind === "ship"
        ? ({ at: "shipped_at", attempts: "ship_attempts", error: "ship_error" } as const)
        : ({ at: "voided_at", attempts: null, error: null } as const);
  }

  // check-and-set with no await in between: the single atomic step Postgres
  // gives `update ... where <latch> is null`.
  async claim(orderSn: string, kind: LatchKind) {
    if (this.failOn.claim) throw new Error("fake claim failure");
    const row = this.orders.get(orderSn) as unknown as Record<string, unknown> | undefined;
    const c = this.cols(kind);
    if (!row || row[c.at] !== null) return false;
    row[c.at] = AT;
    if (c.attempts) row[c.attempts] = (row[c.attempts] as number) + 1;
    if (c.error) row[c.error] = null;
    return true;
  }

  async release(orderSn: string, kind: LatchKind, detail: string | null) {
    if (this.failOn.release) throw new Error("fake release failure");
    const row = this.orders.get(orderSn) as unknown as Record<string, unknown>;
    const c = this.cols(kind);
    row[c.at] = null;
    if (c.error) row[c.error] = detail;
  }

  async recordError(orderSn: string, kind: LatchKind, detail: string) {
    const row = this.orders.get(orderSn) as unknown as Record<string, unknown>;
    const c = this.cols(kind);
    if (c.error) row[c.error] = detail;
  }

  async markVoided(orderSn: string) {
    const row = this.orders.get(orderSn);
    if (row && row.voided_at === null) row.voided_at = AT;
  }

  async hasGameOrder(orderSn: string) {
    this.guard("hasGameOrder");
    return this.gameOrders.has(orderSn);
  }
}

interface Rig {
  store: FakeStore;
  deps: GiftcardDeps;
  sent: Array<{ text: string; shopId?: number; buyerUserId?: number }>;
  issueCalls: Array<{ order: string; line: string; coins: number; quantity: number }>;
  shipCalls: string[];
  voidCalls: Array<{ order: string; reason?: string }>;
  logs: { info: string[]; warn: string[]; error: string[] };
  /** Per-call overrides, consumed in order. Empty = the default success. */
  issueOverride: Map<string, IssueResult>;
  sendResults: SendResult[];
  shipResults: ShipResult[];
  voidResults: VoidResult[];
  /** Shopee payment states the Resend status check returns, in order. Empty = "paid". */
  states: (string | Error)[];
  stateCalls: string[];
}

function rig(): Rig {
  const store = new FakeStore();
  const r: Rig = {
    store,
    sent: [],
    issueCalls: [],
    shipCalls: [],
    voidCalls: [],
    logs: { info: [], warn: [], error: [] },
    issueOverride: new Map(),
    sendResults: [],
    shipResults: [],
    voidResults: [],
    states: [],
    stateCalls: [],
    deps: undefined as unknown as GiftcardDeps,
  };
  r.deps = {
    store,
    issue: async (p) => {
      r.issueCalls.push(p);
      const forced = r.issueOverride.get(p.line);
      if (forced) return forced;
      return {
        ok: true,
        coins: p.coins,
        created: true,
        codes: Array.from({ length: p.quantity }, (_, i) => derive(p.order, p.line, i)),
      };
    },
    voidCodes: async (p) => {
      r.voidCalls.push(p);
      return r.voidResults.shift() ?? { ok: true, voided: 1, redeemed: [] };
    },
    sendMessage: async (p) => {
      r.sent.push({ text: p.text, shopId: p.shopId, buyerUserId: p.buyerUserId });
      return r.sendResults.shift() ?? { sent: true, detail: "sent" };
    },
    ship: async (p) => {
      r.shipCalls.push(p.orderSn);
      return r.shipResults.shift() ?? { shipped: true, detail: "shipped" };
    },
    orderState: async (p) => {
      r.stateCalls.push(p.orderSn);
      const next = r.states.shift() ?? "paid";
      if (next instanceof Error) throw next;
      return next;
    },
    log: {
      info: (m) => r.logs.info.push(m),
      warn: (m) => r.logs.warn.push(m),
      error: (m) => r.logs.error.push(m),
    },
  };
  return r;
}

const LINE_100: GiftLine = { line: "1001:0", itemId: 1001, modelId: 0, coins: 100, quantity: 1 };
const LINE_500x2: GiftLine = { line: "2002:11", itemId: 2002, modelId: 11, coins: 500, quantity: 2 };

const base = { orderSn: ORDER, shopId: 55, buyerUserId: 777, hasGameItems: false, autoShip: true, nudge: true };

/** Everything a code could leak into: the store's rows and every log line. */
function leaks(r: Rig): string[] {
  const dump = JSON.stringify([[...r.store.orders.values()], [...r.store.lines.values()]]);
  const logged = [...r.logs.info, ...r.logs.warn, ...r.logs.error].join("\n");
  return [dump, logged].filter((t) => /UNPK-[0-9A-Z]/.test(t));
}

const deliveryMessages = (r: Rig) => r.sent.filter((s) => s.text.startsWith("[UnpackCard Gift Card]"));
const nudges = (r: Rig) => r.sent.filter((s) => s.text.startsWith("[UnpackCard]\n"));

// ── The happy path, and the retry that must do nothing ───────────────────

test("a paid gift-card order: one code issued, ONE message, one nudge, one ship, no code stored or logged", async () => {
  const r = rig();
  const out = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });

  assert.deepEqual([out.ack, out.sentNow], [true, true]);
  assert.equal(r.issueCalls.length, 1);
  assert.deepEqual(r.issueCalls[0], { order: ORDER, line: "1001:0", coins: 100, quantity: 1 });
  assert.equal(deliveryMessages(r).length, 1);
  assert.ok(deliveryMessages(r)[0].text.includes(derive(ORDER, "1001:0", 0)));
  assert.equal(deliveryMessages(r)[0].buyerUserId, 777);
  assert.equal(nudges(r).length, 1);
  assert.deepEqual(r.shipCalls, [ORDER]);

  const row = r.store.orders.get(ORDER)!;
  assert.ok(row.delivered_at && row.shipped_at);
  assert.equal(row.delivery_attempts, 1);
  assert.equal(r.store.lines.get(ORDER)![0].codes_issued_at, AT);
  assert.deepEqual(leaks(r), [], "a code reached the database or a log");
});

test("a Shopee retry of a delivered order issues nothing, sends nothing, nudges and ships nothing", async () => {
  const r = rig();
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  const before = { issue: r.issueCalls.length, sent: r.sent.length, ship: r.shipCalls.length };

  const again = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });

  assert.deepEqual([again.ack, again.sentNow], [true, false]);
  assert.deepEqual({ issue: r.issueCalls.length, sent: r.sent.length, ship: r.shipCalls.length }, before);
});

test("quantity 2 plus a second line: every code goes in ONE message, issued with the stored quantity", async () => {
  const r = rig();
  const out = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100, LINE_500x2] });

  assert.ok(out.ack && out.sentNow);
  assert.equal(r.issueCalls.length, 2);
  assert.equal(r.issueCalls.find((c) => c.line === "2002:11")!.quantity, 2);
  assert.equal(deliveryMessages(r).length, 1, "one message for the whole order");
  const text = deliveryMessages(r)[0].text;
  for (const code of [derive(ORDER, "1001:0", 0), derive(ORDER, "2002:11", 0), derive(ORDER, "2002:11", 1)]) {
    assert.equal(text.split(`Code: ${code}`).length - 1, 1, `${code} listed once`);
    assert.ok(text.includes(`#code=${code}&coins=`));
  }
  assert.ok(text.includes("Card 3:"));
});

// ── Issue failures ───────────────────────────────────────────────────────

test("UnpackCard unreachable: nothing sent, issue_error recorded, 5xx so Shopee retries; the retry then delivers", async () => {
  const r = rig();
  r.issueOverride.set("1001:0", failure({ kind: "network", ambiguous: true, retryable: true }));

  const first = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.equal(first.ack, false);
  assert.equal(r.sent.length, 0);
  assert.equal(r.store.orders.get(ORDER)!.delivered_at, null);
  assert.match(r.store.lines.get(ORDER)![0].issue_error ?? "", /network/);
  assert.equal(r.shipCalls.length, 0, "never ship an order the buyer holds nothing for");

  r.issueOverride.clear();
  const retry = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.ok(retry.ack && retry.sentNow);
  assert.equal(deliveryMessages(r).length, 1);
  assert.equal(r.store.lines.get(ORDER)![0].issue_error, null, "a later success clears issue_error");
});

test("401 and 409 are ACTION REQUIRED and ACKed: a retry cannot fix them, and nothing is sent", async () => {
  for (const kind of ["unauthorized", "conflict"] as const) {
    const r = rig();
    r.issueOverride.set("1001:0", failure({ kind, status: kind === "conflict" ? 409 : 401, retryable: false }));
    const out = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
    assert.equal(out.ack, true, kind);
    assert.equal(r.sent.length, 0, kind);
    assert.ok(r.logs.error.some((l) => l.includes("ACTION REQUIRED") && l.includes(ORDER)), kind);
    assert.ok(r.store.lines.get(ORDER)![0].issue_error, kind);
  }
});

test("one permanent failure among retryable ones still ACKs; all-retryable NACKs; successes never partially send", async () => {
  const mixed = rig();
  mixed.issueOverride.set("1001:0", failure({ kind: "conflict", status: 409 }));
  mixed.issueOverride.set("2002:11", failure({ kind: "network", ambiguous: true, retryable: true }));
  assert.equal((await processGiftcardOrder(mixed.deps, { ...base, lines: [LINE_100, LINE_500x2] })).ack, true);

  const retryable = rig();
  retryable.issueOverride.set("2002:11", failure({ kind: "unavailable", ambiguous: true, retryable: true }));
  const out = await processGiftcardOrder(retryable.deps, { ...base, lines: [LINE_100, LINE_500x2] });
  assert.equal(out.ack, false);
  assert.equal(retryable.sent.length, 0, "line 1 issued fine, but a half message must not go out");
});

// ── Chat failures: CLAIM -> SEND -> KEEP-OR-RELEASE ───────────────────────

test("a PROVEN chat failure releases the latch and NACKs; the retry sends the SAME codes once", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, detail: "Shopee rejected the send (error_param)" });

  const first = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.equal(first.ack, false);
  assert.equal(r.store.orders.get(ORDER)!.delivered_at, null, "latch released");
  assert.match(r.store.orders.get(ORDER)!.delivery_error ?? "", /error_param/);
  assert.equal(nudges(r).length, 0, "no nudge for a message that did not go out");
  assert.equal(r.shipCalls.length, 0, "no ship for an undelivered order");

  const retry = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.ok(retry.ack && retry.sentNow);
  assert.equal(r.sent.filter((s) => s.text.includes("[UnpackCard Gift Card]")).length, 2, "the failed attempt and the good one");
  const [failed, good] = deliveryMessages(r);
  assert.equal(failed.text, good.text, "re-issuing returns the same codes");
  assert.equal(r.store.orders.get(ORDER)!.delivery_error, null);
  assert.equal(r.store.orders.get(ORDER)!.delivery_attempts, 2);
});

test("an AMBIGUOUS chat failure keeps the latch: no auto-resend, ACK, no nudge, but the order is still shipped", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, ambiguous: true, detail: "timed out" });

  const first = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.deepEqual([first.ack, first.sentNow], [true, false]);
  assert.ok(r.store.orders.get(ORDER)!.delivered_at, "latch KEPT");
  assert.match(r.store.orders.get(ORDER)!.delivery_error ?? "", /timed out/);
  assert.equal(nudges(r).length, 0);
  assert.deepEqual(r.shipCalls, [ORDER]);

  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.equal(deliveryMessages(r).length, 1, "a retry must not send a possible duplicate");
});

test("two concurrent pushes put exactly ONE delivery message on the wire", async () => {
  const r = rig();
  const [a, b] = await Promise.all([
    processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] }),
    processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] }),
  ]);
  assert.equal(deliveryMessages(r).length, 1);
  assert.equal([a, b].filter((x) => x.sentNow).length, 1);
  assert.equal(r.shipCalls.length <= 1, true, "one ship at most");
  assert.equal(nudges(r).length, 1);
});

test("a failed claim sends nothing and NACKs; a failed record issues nothing and NACKs", async () => {
  const claimFails = rig();
  claimFails.store.failOn.claim = true;
  const a = await processGiftcardOrder(claimFails.deps, { ...base, lines: [LINE_100] });
  assert.equal(a.ack, false);
  assert.equal(claimFails.sent.length, 0);

  const recordFails = rig();
  recordFails.store.failOn.recordOrder = true;
  const b = await processGiftcardOrder(recordFails.deps, { ...base, lines: [LINE_100] });
  assert.equal(b.ack, false);
  assert.equal(recordFails.issueCalls.length, 0);
});

test("a latch that cannot be released after a proven failure ACKs (a retry could not send anyway) and says so", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, detail: "rejected" });
  r.store.failOn.release = true;
  const out = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.equal(out.ack, true);
  assert.ok(r.logs.error.some((l) => l.includes("could not be released")));
});

// ── Nudge and ship rules ─────────────────────────────────────────────────

test("a mixed order: the game path ships and nudges, so the gift path does neither", async () => {
  const r = rig();
  const out = await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100], hasGameItems: true });
  assert.ok(out.ack && out.sentNow);
  assert.equal(deliveryMessages(r).length, 1);
  assert.equal(nudges(r).length, 0);
  assert.equal(r.shipCalls.length, 0);
});

test("the switches: no ship when SHOPEE_AUTO_SHIP is off, no nudge when SHOPEE_RECEIPT_NUDGE is off", async () => {
  const r = rig();
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100], autoShip: false, nudge: false });
  assert.equal(deliveryMessages(r).length, 1);
  assert.equal(nudges(r).length, 0);
  assert.equal(r.shipCalls.length, 0);
});

test("ship: a proven failure releases the latch so the next push retries it; ambiguous keeps it; success is once", async () => {
  const r = rig();
  r.shipResults.push({ shipped: false, detail: "rejected" });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.equal(r.store.orders.get(ORDER)!.shipped_at, null, "released");
  assert.match(r.store.orders.get(ORDER)!.ship_error ?? "", /rejected/);

  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.equal(r.shipCalls.length, 2, "the second push retries the ship");
  assert.equal(deliveryMessages(r).length, 1, "and still sends nothing twice");
  assert.ok(r.store.orders.get(ORDER)!.shipped_at);

  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.equal(r.shipCalls.length, 2, "shipped once means shipped once");

  const amb = rig();
  amb.shipResults.push({ shipped: false, ambiguous: true, detail: "timeout" });
  await processGiftcardOrder(amb.deps, { ...base, lines: [LINE_100] });
  assert.ok(amb.store.orders.get(ORDER)!.shipped_at, "ambiguous keeps the latch");
  await processGiftcardOrder(amb.deps, { ...base, lines: [LINE_100] });
  assert.equal(amb.shipCalls.length, 1);
});

test("shipOnce never throws, even when the store does", async () => {
  const r = rig();
  r.store.failOn.readOrder = true;
  await shipOnce(r.deps, { orderSn: ORDER });
  assert.equal(r.shipCalls.length, 0);
});

// ── No code ever leaks, even from a hostile third party ───────────────────

test("a code echoed back inside a chat error is scrubbed before it is stored or logged", async () => {
  const r = rig();
  const code = derive(ORDER, "1001:0", 0);
  r.sendResults.push({ sent: false, detail: `Shopee said: bad message ${code}` });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  assert.deepEqual(leaks(r), []);
  assert.equal(safeDetail(`x ${code} y`), "x UNPK-[redacted] y");
});

// ── Resend ───────────────────────────────────────────────────────────────

test("Resend after a proven failure sends the SAME codes once, then nudges and ships", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, detail: "rejected" });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  const failedText = deliveryMessages(r)[0].text;

  const res = await resendGiftcardOrder(r.deps, { orderSn: ORDER });
  assert.equal(res.ok, true);
  assert.equal(deliveryMessages(r).length, 2);
  assert.equal(deliveryMessages(r)[1].text, failedText, "same codes, no new set");
  assert.equal(deliveryMessages(r)[1].buyerUserId, 777, "addressed from the stored buyer id");
  assert.equal(nudges(r).length, 1);
  assert.ok(r.store.orders.get(ORDER)!.delivered_at);

  const twice = await resendGiftcardOrder(r.deps, { orderSn: ORDER });
  assert.deepEqual([twice.ok, !twice.ok && twice.status], [false, 409]);
  assert.equal(deliveryMessages(r).length, 2, "a second press cannot send a third message");
});

test("Resend is refused on a delivered order, a voided order and an unknown order", async () => {
  const delivered = rig();
  await processGiftcardOrder(delivered.deps, { ...base, lines: [LINE_100] });
  const a = await resendGiftcardOrder(delivered.deps, { orderSn: ORDER });
  assert.deepEqual([a.ok, !a.ok && a.status], [false, 409]);

  const voided = rig();
  voided.sendResults.push({ sent: false, detail: "rejected" });
  await processGiftcardOrder(voided.deps, { ...base, lines: [LINE_100] });
  voided.store.orders.get(ORDER)!.voided_at = AT;
  const b = await resendGiftcardOrder(voided.deps, { orderSn: ORDER });
  assert.deepEqual([b.ok, !b.ok && b.status], [false, 409]);
  assert.equal(deliveryMessages(voided).length, 1, "dead codes are never sent");

  const unknown = await resendGiftcardOrder(rig().deps, { orderSn: "NOPE" });
  assert.deepEqual([unknown.ok, !unknown.ok && unknown.status], [false, 404]);
});

test("Resend on a mixed order does not nudge or ship; the game path owns both", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, detail: "rejected" });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  r.store.gameOrders.add(ORDER);
  const res = await resendGiftcardOrder(r.deps, { orderSn: ORDER });
  assert.equal(res.ok, true);
  assert.equal(nudges(r).length, 0);
  assert.equal(r.shipCalls.length, 0);
});

test("Resend when the send fails again says so and leaves the latch released", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, detail: "rejected" }, { sent: false, detail: "rejected again" });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  const res = await resendGiftcardOrder(r.deps, { orderSn: ORDER });
  assert.equal(res.ok, false);
  assert.equal(r.store.orders.get(ORDER)!.delivered_at, null);
});

test("Resend is refused while the buyer's cancel or return request is open (disputed)", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, detail: "rejected" });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  r.states.push("disputed");
  const res = await resendGiftcardOrder(r.deps, { orderSn: ORDER });
  assert.deepEqual([res.ok, !res.ok && res.status], [false, 409]);
  assert.match(!res.ok ? res.error : "", /cancel or return/);
  assert.equal(deliveryMessages(r).length, 1, "no codes go to a buyer asking for a refund");
  assert.equal(r.shipCalls.length, 0);
  assert.equal(r.store.orders.get(ORDER)!.delivered_at, null);
});

test("Resend is refused on a CANCELLED order whose void did not complete", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, detail: "rejected" });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  r.states.push("cancelled");
  const res = await resendGiftcardOrder(r.deps, { orderSn: ORDER });
  assert.deepEqual([res.ok, !res.ok && res.status], [false, 409]);
  assert.match(!res.ok ? res.error : "", /Void unused codes/);
  assert.equal(deliveryMessages(r).length, 1);
});

test("Resend sends nothing when Shopee cannot be asked for the status", async () => {
  const r = rig();
  r.sendResults.push({ sent: false, detail: "rejected" });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  r.states.push(new Error("shopee timeout"));
  const res = await resendGiftcardOrder(r.deps, { orderSn: ORDER });
  assert.deepEqual([res.ok, !res.ok && res.status], [false, 502]);
  assert.equal(deliveryMessages(r).length, 1);
});

test("Resend checks the status of the right order, and only after the latch checks", async () => {
  const delivered = rig();
  await processGiftcardOrder(delivered.deps, { ...base, lines: [LINE_100] });
  await resendGiftcardOrder(delivered.deps, { orderSn: ORDER });
  assert.deepEqual(delivered.stateCalls, [], "a delivered order is refused without calling Shopee");

  const r = rig();
  r.sendResults.push({ sent: false, detail: "rejected" });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  await resendGiftcardOrder(r.deps, { orderSn: ORDER });
  assert.deepEqual(r.stateCalls, [ORDER]);
});

// ── Void on cancel ───────────────────────────────────────────────────────

test("a cancelled order with no gift-card row is left alone", async () => {
  const r = rig();
  const out = await voidGiftcardOrderOnce(r.deps, { orderSn: ORDER });
  assert.equal(out.note, "no_giftcard_order");
  assert.equal(r.voidCalls.length, 0);
});

test("a cancelled gift-card order is voided ONCE, however many cancel pushes arrive", async () => {
  const r = rig();
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });

  const a = await voidGiftcardOrderOnce(r.deps, { orderSn: ORDER });
  const b = await voidGiftcardOrderOnce(r.deps, { orderSn: ORDER });
  assert.equal(a.note, "voided");
  assert.equal(b.note, "already_voided");
  assert.equal(r.voidCalls.length, 1);
  assert.deepEqual(r.voidCalls[0], { order: ORDER, reason: "shopee_order_cancelled" });
  assert.ok(r.store.orders.get(ORDER)!.voided_at);
});

test("a void that fails releases its latch, so the next cancel push (or the admin button) tries again", async () => {
  const r = rig();
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  r.voidResults.push({ ok: false, kind: "network", status: null, ambiguous: true, retryable: true, detail: "boom" });

  const a = await voidGiftcardOrderOnce(r.deps, { orderSn: ORDER });
  assert.equal(a.note, "void_failed");
  assert.equal(r.store.orders.get(ORDER)!.voided_at, null);
  assert.ok(r.logs.error.some((l) => l.includes("BEFORE refunding")));

  const b = await voidGiftcardOrderOnce(r.deps, { orderSn: ORDER });
  assert.equal(b.note, "voided");
  assert.equal(r.voidCalls.length, 2);
});

test("already-redeemed codes are logged as refund evidence (last 4, player, time) without any full code", async () => {
  const r = rig();
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] });
  const redeemed: RedeemedCode[] = [
    { line: "1001:0", unit: 0, last4: "WXYZ", coins: 100, redeemedAt: "2026-12-11T09:00:00Z", player: "hafizpulls" },
  ];
  r.voidResults.push({ ok: true, voided: 0, redeemed });
  const out = await voidGiftcardOrderOnce(r.deps, { orderSn: ORDER });
  assert.equal(out.redeemed, 1);
  const line = r.logs.error.find((l) => l.includes("ALREADY REDEEMED"));
  assert.ok(line, "no ACTION REQUIRED line for a redeemed code");
  assert.ok(line!.includes("WXYZ") && line!.includes("hafizpulls") && line!.includes("2026-12-11T09:00:00Z"));
  assert.deepEqual(leaks(r), []);
});

// ── handleGiftcardItems: the split the webhook relies on ──────────────────

function splitRig() {
  const r = rig();
  r.store.listings.set("1001:0", 100);
  r.store.listings.set("2002:11", 500);
  return r;
}
const splitBase = { orderSn: ORDER, shopId: 55, buyerUserId: 777, autoShip: true, nudge: true };

test("a gift card never reaches the game path; the games alone come back as `rest`", async () => {
  const r = splitRig();
  const items = [
    { itemId: 9, modelId: 0, quantity: 1 },
    { itemId: 1001, modelId: 0, quantity: 1 },
  ];
  const h = await handleGiftcardItems(r.deps, { ...splitBase, items });
  assert.deepEqual(h.rest, [items[0]]);
  assert.equal(h.hadGiftItems, true);
  assert.equal(h.abort, false);
  assert.ok(h.outcome?.ack);
  assert.equal(deliveryMessages(r).length, 1);
  // Mixed order: the game path owns the nudge and the ship call.
  assert.equal(nudges(r).length, 0);
  assert.equal(r.shipCalls.length, 0);
});

test("an all-gift order leaves nothing for the game path, and ships and nudges itself", async () => {
  const r = splitRig();
  const h = await handleGiftcardItems(r.deps, { ...splitBase, items: [{ itemId: 1001, modelId: 0, quantity: 1 }] });
  assert.deepEqual(h.rest, []);
  assert.equal(nudges(r).length, 1);
  assert.deepEqual(r.shipCalls, [ORDER]);
});

test("an order with no gift cards is returned untouched, with no outcome and no calls", async () => {
  const r = splitRig();
  const items = [{ itemId: 9, modelId: 0, quantity: 1 }];
  const h = await handleGiftcardItems(r.deps, { ...splitBase, items });
  assert.equal(h.rest, items);
  assert.equal(h.outcome, null);
  assert.equal(h.hadGiftItems, false);
  assert.equal(r.issueCalls.length + r.sent.length + r.shipCalls.length, 0);
  assert.equal(r.store.orders.size, 0, "no giftcard_orders row for a game-only order");
});

test("an unreadable giftcard_listings aborts the push with a NACK instead of misfiling a gift card as a game", async () => {
  const r = splitRig();
  r.store.failOn.readListings = true;
  const items = [{ itemId: 1001, modelId: 0, quantity: 1 }];
  const h = await handleGiftcardItems(r.deps, { ...splitBase, items });
  assert.equal(h.abort, true);
  assert.equal(h.outcome?.ack, false);
  assert.ok(r.logs.error.some((l) => l.includes("giftcard_listings")));
  assert.equal(r.issueCalls.length, 0);
});

test("quantity 3 is issued as 3 codes in one message", async () => {
  const r = splitRig();
  await handleGiftcardItems(r.deps, { ...splitBase, items: [{ itemId: 1001, modelId: 0, quantity: 3 }] });
  assert.equal(r.issueCalls[0].quantity, 3);
  assert.equal(deliveryMessages(r).length, 1);
  assert.equal((deliveryMessages(r)[0].text.match(/Tap to add:/g) ?? []).length, 3);
});

test("a quantity over UnpackCard's limit is flagged and NOT issued, and the game items still flow", async () => {
  const r = splitRig();
  const items = [
    { itemId: 1001, modelId: 0, quantity: 21 },
    { itemId: 9, modelId: 0, quantity: 1 },
  ];
  const h = await handleGiftcardItems(r.deps, { ...splitBase, items });
  assert.equal(r.issueCalls.length, 0);
  assert.deepEqual(h.rest, [items[1]]);
  assert.equal(h.outcome?.ack, true, "a retry cannot lower the quantity");
  assert.ok(r.logs.error.some((l) => l.includes("ACTION REQUIRED") && l.includes("1001:0")));
});

test("a gift order whose issue fails NACKs, and the game items still flow back for the game path", async () => {
  const r = splitRig();
  r.issueOverride.set("1001:0", failure({ kind: "network", ambiguous: true, retryable: true }));
  const items = [
    { itemId: 1001, modelId: 0, quantity: 1 },
    { itemId: 9, modelId: 0, quantity: 1 },
  ];
  const h = await handleGiftcardItems(r.deps, { ...splitBase, items });
  assert.equal(h.outcome?.ack, false);
  assert.deepEqual(h.rest, [items[1]], "the game half is not held hostage");
});

// ── deliverOnce is reusable and total ────────────────────────────────────

test("deliverOnce reports 'held' (not a throw) when the message cannot be built", async () => {
  const r = rig();
  r.issueOverride.set("1001:0", { ok: true, coins: 100, created: true, codes: ["not a code &"] });
  await processGiftcardOrder(r.deps, { ...base, lines: [LINE_100] }).catch(() => assert.fail("must not throw"));
  assert.equal(r.sent.length, 0);
  const res = await deliverOnce(r.deps, { orderSn: ORDER, lines: [LINE_100] });
  assert.equal(res.status, "held");
});

// ── The Supabase store, against a minimal recording client ────────────────

test("the real store claims with `... is null` and reads only what it needs", async () => {
  const calls: string[] = [];
  const chain = (table: string, result: unknown) => {
    const q: Record<string, unknown> = {};
    const rec = (name: string) => (...args: unknown[]) => {
      calls.push(`${table}.${name}(${args.map((a) => JSON.stringify(a)).join(",")})`);
      return q;
    };
    for (const m of ["select", "update", "eq", "is", "in", "upsert", "order", "limit"]) q[m] = rec(m);
    q.maybeSingle = async () => ({ data: { delivery_attempts: 2 }, error: null });
    q.then = (resolve: (v: unknown) => void) => resolve(result);
    return q;
  };
  const supabase = { from: (table: string) => chain(table, { data: [{ order_sn: ORDER }], error: null }) };
  const store = createGiftcardStore(supabase as never, () => AT);

  assert.equal(await store.claim(ORDER, "delivery"), true);
  const update = calls.find((c) => c.startsWith("giftcard_orders.update"))!;
  assert.match(update, /"delivered_at":"2026-12-11T08:00:00.000Z"/);
  assert.match(update, /"delivery_attempts":3/);
  assert.ok(calls.includes('giftcard_orders.is("delivered_at",null)'), "the claim must be conditional on the latch being null");

  calls.length = 0;
  await store.claim(ORDER, "void");
  assert.ok(calls.includes('giftcard_orders.is("voided_at",null)'));
});
