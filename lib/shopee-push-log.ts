/**
 * What the Shopee webhook writes to shopee_push_log for one inbound request.
 *
 * WHY THIS IS NOT JUST "THE WHOLE BODY". /api/webhooks/shopee is public, and
 * it logs every request BEFORE it can act on the signature. It used to store
 * the full raw body of every request, signed or not, with no size cap — so
 * anyone could POST multi-megabyte junk, get a 200 (no ordersn), and fill the
 * database until Supabase put it into read-only mode, which stops fulfilment,
 * delivery latches and the lookup rate limiter (finding 2026-12-08).
 *
 * Now:
 *   - A signature-VALID body of sane size is stored whole, exactly as before:
 *     that row is the reconciliation record of record (Shopee never
 *     redelivers a missed push).
 *   - An unsigned or oversized body stores METADATA only: its size and a short
 *     prefix, enough to recognise the Console "Verify" handshake or diagnose a
 *     wrong push key, and bounded no matter what is sent.
 *   - The short text columns taken from the payload are truncated too.
 *
 * No imports: must stay loadable on bare `node --test`.
 */

/** Shopee pushes are a few hundred bytes. Anything near this is not one. */
export const MAX_LOGGED_PUSH_BYTES = 64 * 1024;

/** How much of an unsigned/oversized body is kept, for diagnosis. */
export const UNVERIFIED_PREFIX_CHARS = 256;

/** Cap for the ordersn / order_status text columns. Real values are ~14 chars. */
const SHORT_FIELD_MAX = 64;

export interface PushLogRow {
  push_code: number | null;
  shop_id: number | null;
  ordersn: string | null;
  order_status: string | null;
  signature_valid: boolean;
  raw_payload: unknown;
}

function shortText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.slice(0, SHORT_FIELD_MAX);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function buildPushLogRow(rawBody: string, signatureValid: boolean): PushLogRow {
  let parsed: unknown = undefined;
  let parseOk = false;
  if (rawBody.length <= MAX_LOGGED_PUSH_BYTES) {
    try {
      parsed = JSON.parse(rawBody);
      parseOk = true;
    } catch {
      parseOk = false;
    }
  }

  const obj = (parseOk && parsed && typeof parsed === "object" ? parsed : {}) as {
    code?: unknown;
    shop_id?: unknown;
    data?: { ordersn?: unknown; status?: unknown } | null;
  };
  const data = obj.data && typeof obj.data === "object" ? obj.data : {};

  const storeWhole = signatureValid && rawBody.length <= MAX_LOGGED_PUSH_BYTES;
  const raw_payload = storeWhole
    ? parseOk
      ? parsed
      : { unparsed: rawBody }
    : {
        unverified: !signatureValid,
        bytes: rawBody.length,
        prefix: rawBody.slice(0, UNVERIFIED_PREFIX_CHARS),
      };

  return {
    push_code: finiteNumber(obj.code),
    shop_id: finiteNumber(obj.shop_id),
    ordersn: shortText(data.ordersn),
    order_status: shortText(data.status),
    signature_valid: signatureValid,
    raw_payload,
  };
}
