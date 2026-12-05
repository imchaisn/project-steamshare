/**
 * One signed Shopee shop-level API call, using the stored shop token.
 * Shared by the bump cron (lib/shopee-boost.ts) and the review lookup
 * (lib/shopee-reviews.ts). Imports are deferred for the same reason as the
 * rest of lib/: bare `node --test` does not resolve the `@/` alias.
 */

export type ShopeeJson = { error?: string; message?: string; response?: Record<string, unknown> };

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
  const res = await fetch(`${SHOPEE_API_HOST}${path}?${q.toString()}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as ShopeeJson;
}
