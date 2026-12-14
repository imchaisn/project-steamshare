/**
 * UnpackCard gift codes, sold through our Shopee shop.
 *
 * Three things live here, all of them importable by bare `node --test` (no
 * `@/` alias, no Supabase, no `next/*`) so the parts that reach a buyer or
 * touch money are unit-tested:
 *
 *   1. The CLIENT for UnpackCard's three server-to-server endpoints
 *      (issue / void / order), with a typed result that separates a PROVEN
 *      failure from an AMBIGUOUS one.
 *   2. buildGiftCardMessage() / buildGiftCardReceiptNudgeMessage(): the two
 *      Shopee chat messages, text approved in the 2026-12-11 demo.
 *   3. splitGiftcardItems(): which of an order's line items are gift cards.
 *
 * The contract with UnpackCard's side is binding and short; it is restated
 * here so nobody has to go looking for it:
 *
 *   Auth      Authorization: Bearer <UNPACKCARD_GIFT_SELLER_KEY>, JSON body,
 *             server to server. The key is one secret per seller; UnpackCard
 *             stores only its SHA-256.
 *   Codes     DERIVED on UnpackCard's side from (seller, order, line, unit), so
 *             a repeat issue call returns the SAME codes. That is why this
 *             side never stores a code: asking again is how we get it back.
 *   issue     POST /api/giftcodes/issue  { order, line, coins, quantity }
 *             200 { codes, coins, created } | 401 bad_key | 400 bad_request |
 *             409 conflict (same order+line, different coins or quantity) |
 *             503 not_configured | 500 unavailable
 *   void      POST /api/giftcodes/void   { order, line?, reason? }
 *             200 { voided, redeemed: [{ line, unit, last4, coins, redeemedAt, player }] }
 *   order     POST /api/giftcodes/order  { order }
 *             200 { codes: [{ line, unit, last4, coins, status, redeemedAt, player }] }
 *
 * ── THE TWO RULES THAT MATTER MOST ───────────────────────────────────────
 * 1. A CODE IS MONEY. It exists in this process only between the issue call's
 *    response and the chat send. It is never logged, never put in an error
 *    string, never written to the database. Every `detail` this module
 *    returns is built from a status code and a short error token, never from
 *    a response body. The seller key is never logged either.
 * 2. WE CAN BE WRONG ABOUT WHETHER A CALL LANDED. A timeout or a 5xx does not
 *    tell us what UnpackCard did. Every failure therefore carries `ambiguous`,
 *    and callers must not treat an ambiguous failure as proof of anything.
 *    (Issue and void are both idempotent on UnpackCard's side, so for THIS
 *    client an ambiguous failure is safe to repeat. The flag still matters:
 *    it is the same vocabulary lib/shopee-chat.ts uses, and the webhook's
 *    keep-or-release decisions read it.)
 */

/* ------------------------------------------------------------------------ */
/* Faces                                                                     */
/* ------------------------------------------------------------------------ */

/**
 * The coin faces UnpackCard will issue — its GIFT_CARD_VALUES. Anything else is
 * a 400. Kept in step with the check constraints in migration 0017 and with
 * scripts/seed-giftcard-listings.mjs; there is a test that the three agree
 * about the list in this file.
 */
export const GIFT_COIN_FACES = [10, 25, 50, 100, 250, 500, 1000, 2000] as const;

export function isGiftCoinFace(value: unknown): value is (typeof GIFT_COIN_FACES)[number] {
  return typeof value === "number" && (GIFT_COIN_FACES as readonly number[]).includes(value);
}

/** UnpackCard's bound on one issue call. */
export const GIFT_MAX_QUANTITY = 20;

/** The www host, never the apex: the apex 308-redirects, and a POST does not survive that. */
export const DEFAULT_UNPACKCARD_API_URL = "https://www.unpackcard.com";

/* ------------------------------------------------------------------------ */
/* Client                                                                    */
/* ------------------------------------------------------------------------ */

/** Never hang a webhook on a third party. Shopee's own push timeout is far longer than this. */
const REQUEST_TIMEOUT_MS = 10_000;

export interface GiftApiConfig {
  /** Defaults to UNPACKCARD_API_URL, then https://www.unpackcard.com. */
  baseUrl?: string;
  /** Defaults to UNPACKCARD_GIFT_SELLER_KEY. */
  sellerKey?: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export type GiftApiFailureKind =
  /** No seller key configured here. Nothing was sent. */
  | "no_key"
  /** 401 bad_key: unknown or inactive key. A retry cannot fix it. */
  | "unauthorized"
  /** 400 bad_request: our request was wrong. A retry cannot fix it. */
  | "bad_request"
  /** 409 conflict: this (order, line) was seen with a different coins or quantity. */
  | "conflict"
  /** 503 not_configured: UnpackCard has no derive secret yet. Fixable on their side. */
  | "not_configured"
  /** 500 unavailable, or any other 5xx. */
  | "unavailable"
  /** The request never got an answer: DNS, connection reset. */
  | "network"
  | "timeout"
  /** A 2xx whose body was not what the contract promises. */
  | "malformed"
  /** A 3xx. A POST does not survive a redirect, and a key must not follow one. */
  | "redirect";

export interface GiftApiFailure {
  ok: false;
  kind: GiftApiFailureKind;
  /** HTTP status, or null when there was no response. */
  status: number | null;
  /**
   * true when we cannot tell whether UnpackCard acted on the call: a timeout,
   * a dropped connection, a 5xx, or a 2xx we could not read. false when the
   * request provably was not acted on (it never left, or was answered 4xx).
   */
  ambiguous: boolean;
  /**
   * Whether trying the SAME call again later could plausibly succeed. false
   * for 401 / 400 / 409 / 3xx: those are answers, and asking again gets the
   * same answer. The webhook turns this into ACK (false) or NACK (true).
   */
  retryable: boolean;
  /** Operator-facing. Built from the status and an error token only; never a body, never a code or key. */
  detail: string;
}

export interface IssueOk {
  ok: true;
  /** Exactly `quantity` codes. ⚠ LIVE MONEY: chat message only, never logged or stored. */
  codes: string[];
  coins: number;
  /** false on a repeat call, which returns the same codes. */
  created: boolean;
}

export type IssueResult = IssueOk | GiftApiFailure;

export interface RedeemedCode {
  line: string;
  unit: number;
  last4: string;
  coins: number;
  redeemedAt: string | null;
  /** The redeemer's PUBLIC username, or null. Never an email, never an id. */
  player: string | null;
}

export interface VoidOk {
  ok: true;
  voided: number;
  /** Codes that could NOT be voided because they were already used: refund evidence. */
  redeemed: RedeemedCode[];
}

export type VoidResult = VoidOk | GiftApiFailure;

export type GiftCodeStatus = "unused" | "redeemed" | "void";

export interface OrderCodeStatus {
  line: string;
  unit: number;
  last4: string;
  coins: number;
  status: GiftCodeStatus;
  redeemedAt: string | null;
  player: string | null;
}

export interface OrderStatusOk {
  ok: true;
  codes: OrderCodeStatus[];
}

export type OrderStatusResult = OrderStatusOk | GiftApiFailure;

function resolveConfig(config?: GiftApiConfig) {
  const baseUrl = (
    config?.baseUrl ??
    process.env.UNPACKCARD_API_URL ??
    DEFAULT_UNPACKCARD_API_URL
  )
    .trim()
    .replace(/\/+$/, "");
  return {
    baseUrl: baseUrl || DEFAULT_UNPACKCARD_API_URL,
    sellerKey: (config?.sellerKey ?? process.env.UNPACKCARD_GIFT_SELLER_KEY ?? "").trim(),
    fetchFn: config?.fetchFn ?? fetch,
    timeoutMs: config?.timeoutMs ?? REQUEST_TIMEOUT_MS,
  };
}

function failure(
  kind: GiftApiFailureKind,
  status: number | null,
  ambiguous: boolean,
  retryable: boolean,
  detail: string,
): GiftApiFailure {
  return { ok: false, kind, status, ambiguous, retryable, detail };
}

/**
 * Pull a short error token (`bad_key`, `conflict`, ...) out of an error body,
 * and nothing else. The token is whitelisted to [a-z_] and capped, so a body
 * that unexpectedly carried a code or a key cannot ride into a log line.
 */
function errorToken(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const raw = (body as { error?: unknown }).error;
  if (typeof raw !== "string") return null;
  return /^[a-z_]{1,32}$/.test(raw) ? raw : null;
}

/**
 * POST a JSON body, return either the parsed 2xx body or a typed failure.
 * Never throws.
 */
async function postJson(
  path: string,
  body: Record<string, unknown>,
  config?: GiftApiConfig,
): Promise<{ ok: true; json: unknown } | GiftApiFailure> {
  const { baseUrl, sellerKey, fetchFn, timeoutMs } = resolveConfig(config);

  if (!sellerKey) {
    return failure(
      "no_key",
      null,
      false,
      true,
      "UNPACKCARD_GIFT_SELLER_KEY is not set, so UnpackCard was not called.",
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sellerKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      // A key must not follow a redirect to another host, and a POST does not
      // survive one. The default base URL is already the final www host.
      redirect: "manual",
      cache: "no-store",
    });
  } catch (err) {
    clearTimeout(timer);
    const aborted = err instanceof Error && err.name === "AbortError";
    // Neither can tell us whether the request was processed: it may have been
    // received and the answer lost.
    return aborted
      ? failure("timeout", null, true, true, `UnpackCard did not answer within ${timeoutMs} ms.`)
      : failure("network", null, true, true, "The request to UnpackCard failed before any answer came back.");
  }

  if (res.status >= 300 && res.status < 400) {
    clearTimeout(timer);
    return failure(
      "redirect",
      res.status,
      false,
      false,
      `UnpackCard answered ${res.status} (a redirect). Set UNPACKCARD_API_URL to the final https://www host.`,
    );
  }

  // The timer keeps running until the body is read: a server that sends
  // headers and then stalls must not hang the webhook either. An abort here
  // lands in the catch and reads as "no usable body", which every branch
  // below treats as ambiguous for a 2xx.
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  } finally {
    clearTimeout(timer);
  }

  if (res.ok) {
    if (json === null || typeof json !== "object") {
      return failure(
        "malformed",
        res.status,
        true,
        true,
        `UnpackCard answered ${res.status} with a body that is not JSON.`,
      );
    }
    return { ok: true, json };
  }

  const token = errorToken(json);
  const suffix = token ? ` (${token})` : "";
  switch (res.status) {
    case 401:
      return failure("unauthorized", 401, false, false, `UnpackCard refused the seller key: 401${suffix}.`);
    case 400:
      return failure("bad_request", 400, false, false, `UnpackCard rejected the request: 400${suffix}.`);
    case 409:
      return failure(
        "conflict",
        409,
        false,
        false,
        `UnpackCard already knows this order line with a different coins or quantity: 409${suffix}.`,
      );
    case 503:
      // Only `not_configured` is a clean "I did nothing". A bare 503 from a
      // gateway says nothing about what happened behind it.
      return token === "not_configured"
        ? failure("not_configured", 503, false, true, `UnpackCard is not configured to issue codes yet: 503${suffix}.`)
        : failure("unavailable", 503, true, true, `UnpackCard answered 503${suffix}.`);
    default:
      return res.status >= 500
        ? failure("unavailable", res.status, true, true, `UnpackCard answered ${res.status}${suffix}.`)
        : failure("bad_request", res.status, false, false, `UnpackCard answered ${res.status}${suffix}.`);
  }
}

// ── Shape checks ──────────────────────────────────────────────────────────

/** `UNPK-XXXX-XXXX-XXXX`, Crockford base32 (no I, L, O, U). */
const CODE_PATTERN = /^UNPK-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

export function isGiftCode(value: unknown): value is string {
  return typeof value === "string" && CODE_PATTERN.test(value);
}

/** What a MALFORMED failure says. Fixed text, so no part of the body can reach a log. */
const MALFORMED_DETAIL = "UnpackCard answered 200 but the body did not match the contract.";

function asNullableString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : undefined;
}

function parseRedeemed(value: unknown): RedeemedCode | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  const redeemedAt = asNullableString(r.redeemedAt);
  const player = asNullableString(r.player);
  if (
    typeof r.line !== "string" ||
    typeof r.unit !== "number" ||
    typeof r.last4 !== "string" ||
    typeof r.coins !== "number" ||
    redeemedAt === undefined ||
    player === undefined
  ) {
    return null;
  }
  return { line: r.line, unit: r.unit, last4: r.last4, coins: r.coins, redeemedAt, player };
}

/**
 * Ask UnpackCard for the codes of one order line. Idempotent: the same
 * (order, line, coins, quantity) returns the same codes with created=false.
 *
 * Checks the answer against what was asked: `quantity` codes, every one
 * well-formed, and the same coins. A 200 that fails any of that is MALFORMED
 * (ambiguous), never a delivery of whatever came back: a short or garbled
 * answer must not become a chat message a buyer cannot use.
 */
export async function issueGiftCodes(
  params: { order: string; line: string; coins: number; quantity: number },
  config?: GiftApiConfig,
): Promise<IssueResult> {
  const { order, line, coins, quantity } = params;
  const res = await postJson("/api/giftcodes/issue", { order, line, coins, quantity }, config);
  if (!res.ok) return res;

  const body = res.json as { codes?: unknown; coins?: unknown; created?: unknown };
  const codes = body.codes;
  if (
    !Array.isArray(codes) ||
    codes.length !== quantity ||
    !codes.every(isGiftCode) ||
    new Set(codes).size !== codes.length ||
    body.coins !== coins ||
    typeof body.created !== "boolean"
  ) {
    return failure("malformed", 200, true, true, MALFORMED_DETAIL);
  }
  return { ok: true, codes: codes as string[], coins, created: body.created };
}

/**
 * Void every UNUSED code of an order (and one line, if given). Idempotent:
 * voiding again changes nothing. Returns the codes that could not be voided
 * because somebody already redeemed them.
 */
export async function voidGiftCodes(
  params: { order: string; line?: string; reason?: string },
  config?: GiftApiConfig,
): Promise<VoidResult> {
  const body: Record<string, unknown> = { order: params.order };
  if (params.line) body.line = params.line;
  if (params.reason) body.reason = params.reason.slice(0, 120);
  const res = await postJson("/api/giftcodes/void", body, config);
  if (!res.ok) return res;

  const parsed = res.json as { voided?: unknown; redeemed?: unknown };
  if (typeof parsed.voided !== "number" || !Array.isArray(parsed.redeemed)) {
    return failure("malformed", 200, true, true, MALFORMED_DETAIL);
  }
  const redeemed: RedeemedCode[] = [];
  for (const entry of parsed.redeemed) {
    const r = parseRedeemed(entry);
    if (!r) return failure("malformed", 200, true, true, MALFORMED_DETAIL);
    redeemed.push(r);
  }
  return { ok: true, voided: parsed.voided, redeemed };
}

/** Per-code status of an order: last 4, unused / redeemed / void, who and when. Read-only. */
export async function getGiftOrderStatus(
  order: string,
  config?: GiftApiConfig,
): Promise<OrderStatusResult> {
  const res = await postJson("/api/giftcodes/order", { order }, config);
  if (!res.ok) return res;

  const parsed = res.json as { codes?: unknown };
  if (!Array.isArray(parsed.codes)) {
    return failure("malformed", 200, true, true, MALFORMED_DETAIL);
  }
  const codes: OrderCodeStatus[] = [];
  for (const entry of parsed.codes) {
    if (typeof entry !== "object" || entry === null) {
      return failure("malformed", 200, true, true, MALFORMED_DETAIL);
    }
    const c = entry as Record<string, unknown>;
    const redeemedAt = asNullableString(c.redeemedAt);
    const player = asNullableString(c.player);
    if (
      typeof c.line !== "string" ||
      typeof c.unit !== "number" ||
      typeof c.last4 !== "string" ||
      typeof c.coins !== "number" ||
      (c.status !== "unused" && c.status !== "redeemed" && c.status !== "void") ||
      redeemedAt === undefined ||
      player === undefined
    ) {
      return failure("malformed", 200, true, true, MALFORMED_DETAIL);
    }
    codes.push({
      line: c.line,
      unit: c.unit,
      last4: c.last4,
      coins: c.coins,
      status: c.status,
      redeemedAt,
      player,
    });
  }
  return { ok: true, codes };
}

/* ------------------------------------------------------------------------ */
/* Which line items are gift cards                                           */
/* ------------------------------------------------------------------------ */

/** The shape of one purchased line this module needs; structurally a ShopeeOrderItem. */
export interface GiftSplitItem {
  itemId: number;
  modelId: number;
  quantity?: number | null;
}

/** One gift-card line of an order, ready to issue. */
export interface GiftLine {
  /** `${itemId}:${modelId}`, the exact `line` string sent to UnpackCard. */
  line: string;
  itemId: number;
  modelId: number;
  coins: number;
  quantity: number;
}

export interface GiftSplit<T extends GiftSplitItem> {
  /** One entry per distinct (item, model), quantities of repeats added together. */
  giftLines: GiftLine[];
  /** Everything that is not a gift card: the game path's input, in Shopee's order. */
  rest: T[];
  /** Gift-card lines whose quantity was missing or unusable and was assumed to be 1. */
  assumedQuantity: GiftLine[];
  /** Gift-card lines that cannot be issued as asked (quantity over UnpackCard's bound). */
  invalid: Array<{ line: GiftLine; reason: string }>;
}

export function giftLineKey(itemId: number, modelId: number): string {
  return `${itemId}:${modelId}`;
}

/**
 * Split an order's line items into gift cards and everything else.
 *
 * Match rule is the same as the game path's, on purpose: exact (item_id,
 * model_id) first, then the (item_id, 0) row for a listing with no variations.
 * `listings` maps `${item_id}:${model_id}` to coins.
 *
 * Pure, and never throws: an unrecognised item is simply `rest`.
 *
 * A gift item with no usable quantity is treated as 1 and reported in
 * `assumedQuantity`, because dropping it would leave a paying buyer with
 * nothing, and the caller logs it so a human can check the Shopee order. A
 * quantity above UnpackCard's bound of 20 is reported in `invalid` and is NOT
 * issued: sending part of what was paid for would look like a clean delivery.
 */
export function splitGiftcardItems<T extends GiftSplitItem>(
  items: T[],
  listings: ReadonlyMap<string, number>,
): GiftSplit<T> {
  const rest: T[] = [];
  const byLine = new Map<string, GiftLine>();
  const assumed = new Set<string>();

  for (const item of items) {
    const coins =
      listings.get(giftLineKey(item.itemId, item.modelId)) ?? listings.get(giftLineKey(item.itemId, 0));
    if (coins === undefined) {
      rest.push(item);
      continue;
    }
    const usable =
      typeof item.quantity === "number" && Number.isInteger(item.quantity) && item.quantity > 0;
    const quantity = usable ? (item.quantity as number) : 1;
    const key = giftLineKey(item.itemId, item.modelId);
    if (!usable) assumed.add(key);

    const existing = byLine.get(key);
    if (existing) {
      existing.quantity += quantity;
    } else {
      byLine.set(key, { line: key, itemId: item.itemId, modelId: item.modelId, coins, quantity });
    }
  }

  const giftLines = [...byLine.values()];
  const invalid: GiftSplit<T>["invalid"] = [];
  for (const l of giftLines) {
    if (l.quantity > GIFT_MAX_QUANTITY) {
      invalid.push({
        line: l,
        reason: `quantity ${l.quantity} is over UnpackCard's limit of ${GIFT_MAX_QUANTITY} per line`,
      });
    }
  }

  return {
    giftLines,
    rest,
    assumedQuantity: giftLines.filter((l) => assumed.has(l.line)),
    invalid,
  };
}

/* ------------------------------------------------------------------------ */
/* The chat messages                                                         */
/* ------------------------------------------------------------------------ */

const REDEEM_URL = "https://www.unpackcard.com/redeem";

/** 1000 -> "1,000". Deterministic: does not depend on the runtime's ICU data. */
function formatCoins(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * The link a buyer taps. The code sits after the `#`, which a browser never
 * sends to any server, so it cannot land in UnpackCard's logs or analytics.
 * `coins` is display-only: the credit always comes from the code itself.
 */
export function buildRedeemLink(code: string, coins: number): string {
  return `${REDEEM_URL}#code=${code}&coins=${coins}`;
}

export interface GiftCardMessageLine {
  coins: number;
  /** ⚠ LIVE one-use codes. Goes into the chat message and nowhere else. */
  codes: string[];
}

export interface GiftCardMessageInput {
  orderSn: string;
  lines: GiftCardMessageLine[];
}

/**
 * Render the ONE Shopee-chat message that carries every code of an order.
 *
 * ── THE TEXT IS THE APPROVED DEMO'S ──────────────────────────────────────
 * Wording, emoji, line breaks and the English-then-Malay pairing come from the
 * 2026-12-11 demo Chaison approved ("Yes, build it"). The Malay lines exist
 * for the same reason as in buildDeliveryMessage: a material share of buyers
 * read them first. The one change from the demo's first draft is the link,
 * which is now `#code=<CODE>&coins=<N>` per the contract with UnpackCard.
 *
 * ── RULES ────────────────────────────────────────────────────────────────
 *   - Every code appears exactly once as text, and once inside its own link.
 *   - "Card k:" is shown only when the ORDER holds more than one code, and k
 *     counts across lines (a 100-coin line then a 500-coin line is Card 1, 2).
 *   - The word is "coins", never "UC".
 *   - The share warning and the 18+ line are always present.
 *   - Throws on an empty order, an empty line or a malformed code. A message
 *     with no code, or a code that breaks its own link, is worse than none:
 *     the caller must see the failure and keep the latch.
 */
export function buildGiftCardMessage({ orderSn, lines }: GiftCardMessageInput): string {
  if (typeof orderSn !== "string" || orderSn.trim() === "") {
    throw new Error("buildGiftCardMessage requires a non-empty order id");
  }
  const total = lines.reduce((n, l) => n + l.codes.length, 0);
  if (lines.length === 0 || total === 0) {
    throw new Error("buildGiftCardMessage requires at least one code");
  }

  const body: string[] = [];
  let n = 0;
  for (const line of lines) {
    if (!isGiftCoinFace(line.coins)) {
      throw new Error("buildGiftCardMessage got a line with a coin face UnpackCard does not issue");
    }
    for (const code of line.codes) {
      // Letters, digits and hyphens only: it is going into a URL fragment, and
      // a space or `&` in it would cut the link short.
      if (typeof code !== "string" || !/^[A-Za-z0-9-]+$/.test(code)) {
        throw new Error("buildGiftCardMessage got a code that is empty or has unsafe characters");
      }
      n += 1;
      body.push(
        `${total > 1 ? `Card ${n}: ` : ""}${formatCoins(line.coins)}-coin gift card`,
        `Code: ${code}`,
        `👉 Tap to add: ${buildRedeemLink(code, line.coins)}`,
        ``,
      );
    }
  }

  return [
    `[UnpackCard Gift Card]`,
    `Order ID: ${orderSn.trim()}`,
    ``,
    ...body,
    `Sign in or sign up, then tap Add. Or type the code in Wallet → Top up → Gift cards.`,
    `Log masuk atau daftar, kemudian tekan Add. Atau taip kod di Wallet → Top up → Gift cards.`,
    ``,
    `⚠️ Each code works once. Never share it: anyone with the code can use it.`,
    `⚠️ Setiap kod sekali guna sahaja. Jangan kongsi kod ini.`,
    ``,
    `18+. Coins are for packs and the Shop on UnpackCard. They can't be cashed out.`,
  ].join("\n");
}

/**
 * The "please press Order Received" message that follows a gift-card delivery.
 *
 * Same job as buildReceiptNudgeMessage() in lib/fulfillment.ts, with the
 * condition changed for a product with no game to log into: the buyer is asked
 * once "the coins show in your UnpackCard balance", so nobody gives up their
 * Shopee protection before checking the code works. Pressing Order Received
 * releases escrow and ends the dispute window; do not shorten that condition.
 *
 * ── WHAT THIS MESSAGE MUST NEVER CARRY ───────────────────────────────────
 *   1. NO CODE. Every extra copy of a code is another place it can be read.
 *   2. NO REWARD FOR A RATING, in any shape: no voucher, discount, coins,
 *      gift or star count. Offering one for a rating is an incentivised
 *      review, which Shopee's rules forbid (docs/promotions-and-bundles.md
 *      § 6a). The tests fail the build if one appears.
 */
export function buildGiftCardReceiptNudgeMessage({ orderSn }: { orderSn: string }): string {
  if (typeof orderSn !== "string" || orderSn.trim() === "") {
    throw new Error("buildGiftCardReceiptNudgeMessage requires a non-empty order id");
  }
  return [
    `[UnpackCard]`,
    `Order ID: ${orderSn.trim()}`,
    ``,
    `✅ Everything for this order has been sent above.`,
    ``,
    `Once the coins show in your UnpackCard balance, please tap "Order Received" in Shopee and leave us a rating. It really helps 🙏`,
    ``,
    `Setelah syiling masuk ke baki UnpackCard anda, sila tekan "Pesanan Diterima" dan beri rating 🙏`,
    ``,
    `⚠️ Any issue? Message us here first, we'll sort it out.`,
  ].join("\n");
}
