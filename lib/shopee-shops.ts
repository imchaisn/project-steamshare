/**
 * Pure helpers for running more than one Shopee shop on this one Open Platform
 * app (2026-12-13: shop 2 sells UnpackCard gift codes, Steamshare's own shop
 * keeps selling games). No imports, so `node --test` can load this file
 * directly, like lib/shopee-boost.ts.
 *
 * Shopee allows one app to hold any number of authorized shops. What breaks
 * with two is code that asks for "the" shop. The rules below keep that code
 * pointed at Steamshare's shop, and keep a quiet shop's token alive.
 */

export interface ShopTokenRow {
  shop_id: number;
  authorized_at: string;
  refresh_token_expires_at: string;
}

/**
 * Which shop a caller gets when it does not name one.
 *
 * 1. SHOPEE_PRIMARY_SHOP_ID, if set and on file.
 * 2. Otherwise the shop authorized FIRST. That is Steamshare's shop, which
 *    was authorized in September 2026, long before any second shop.
 *
 * Before this, the query was `limit(1)` with no ORDER BY, so with two rows
 * Postgres could hand back either one. Chat replies or listing boosts could
 * then hit the gift-card shop.
 */
export function pickPrimaryShopRow<T extends ShopTokenRow>(
  rows: readonly T[],
  primaryShopIdEnv?: string,
): T | null {
  if (rows.length === 0) return null;
  const wanted = Number(primaryShopIdEnv);
  if (primaryShopIdEnv && Number.isFinite(wanted) && wanted > 0) {
    const hit = rows.find((r) => Number(r.shop_id) === wanted);
    if (hit) return hit;
  }
  return [...rows].sort(
    (a, b) =>
      new Date(a.authorized_at).getTime() - new Date(b.authorized_at).getTime() ||
      Number(a.shop_id) - Number(b.shop_id),
  )[0];
}

/**
 * Days of refresh-token life left at which the daily cron refreshes a shop.
 *
 * A refresh token lives 30 days and is single-use. A busy shop refreshes
 * itself every 4 hours through getValidAccessToken(), so its refresh token
 * always has about 30 days left and the cron leaves it alone (this avoids two
 * refreshes racing on the same single-use token). A quiet shop, like a new
 * gift-card shop, gets refreshed once its token drops under 20 days left,
 * so in practice every ~10 days, well before the 30-day death.
 */
export const REFRESH_WHEN_DAYS_LEFT = 20;

export function pickShopsToRefresh<T extends ShopTokenRow>(
  rows: readonly T[],
  nowMs: number,
  daysLeft = REFRESH_WHEN_DAYS_LEFT,
): T[] {
  const limit = nowMs + daysLeft * 24 * 60 * 60 * 1000;
  return rows.filter((r) => {
    const t = new Date(r.refresh_token_expires_at).getTime();
    // An already-dead token cannot be refreshed: it needs the shop owner to
    // authorize again. Leave it for the report instead of failing every day.
    return Number.isFinite(t) && t > nowMs && t <= limit;
  });
}

export type AuthRedirect =
  | { kind: "shop"; code: string; shopId: number }
  | { kind: "main"; code: string; mainAccountId: number }
  | { kind: "error"; message: string };

/**
 * Read Shopee's redirect after a seller confirms authorization.
 *
 * Shop-account login  -> ?code=..&shop_id=..
 * Main-account login  -> ?code=..&main_account_id=..  (can cover several shops)
 *
 * The old callback only knew the first form and answered 400 to the second,
 * so a shop bound under a main account could not be connected.
 */
export function parseAuthRedirect(params: URLSearchParams): AuthRedirect {
  const code = params.get("code");
  if (!code) return { kind: "error", message: "Missing code in the redirect." };
  const shopId = Number(params.get("shop_id"));
  if (params.get("shop_id") && Number.isSafeInteger(shopId) && shopId > 0) {
    return { kind: "shop", code, shopId };
  }
  const mainId = Number(params.get("main_account_id"));
  if (params.get("main_account_id") && Number.isSafeInteger(mainId) && mainId > 0) {
    return { kind: "main", code, mainAccountId: mainId };
  }
  return { kind: "error", message: "Missing shop_id or main_account_id in the redirect." };
}
