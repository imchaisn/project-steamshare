/**
 * One signed Shopee shop-level API call, using the stored shop token.
 * Shared by the bump cron (lib/shopee-boost.ts) and the review lookup
 * (lib/shopee-reviews.ts). Imports are deferred for the same reason as the
 * rest of lib/: bare `node --test` does not resolve the `@/` alias.
 */

export type ShopeeJson = { error?: string; message?: string; response?: Record<string, unknown> };

/**
 * Per-call timeout. There used to be none, so one slow Shopee call could eat a
 * cron function's whole maxDuration (the follow-up route has 60 s) and get it
 * killed mid-batch, between a claim and its send (finding 2026-12-08). Same
 * 10 s as lib/shopee-chat.ts. A timeout throws, and every caller already
 * treats a throw as a failed call.
 */
export const SHOP_CALL_TIMEOUT_MS = 10_000;

export async function shopeeShopCall(
  path: string,
  params: Record<string, string>,
  body?: unknown,
): Promise<ShopeeJson> {
  const { getValidAccessToken, getStoredShopToken, signShopRequest } = await import("@/lib/shopee-auth");
  const { SHOPEE_API_HOST } = await import("@/lib/shopee-api");
  const stored = await getStoredShopToken();
  if (!stored) throw new Error("no authorized Shopee shop on file");
  const accessToken = await getValidAccessToken(stored.shopId);
  const { timestamp, sign } = await signShopRequest(path, accessToken, stored.shopId);
  const q = new URLSearchParams({
    partner_id: String(process.env.SHOPEE_PARTNER_ID ?? ""),
    timestamp: String(timestamp),
    access_token: accessToken,
    shop_id: String(stored.shopId),
    sign,
    ...params,
  });
  // AbortController, not AbortSignal.timeout(): see lib/shopee-api.ts — the
  // latter is outside this project's TS lib baseline.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SHOP_CALL_TIMEOUT_MS);
  try {
    const res = await fetch(`${SHOPEE_API_HOST}${path}?${q.toString()}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    return (await res.json()) as ShopeeJson;
  } finally {
    clearTimeout(timer);
  }
}
