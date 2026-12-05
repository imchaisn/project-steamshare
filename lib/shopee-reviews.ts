/**
 * Which orders already have a Shopee review — so the rating follow-up never
 * asks a buyer who has already rated.
 *
 * Shopee's `v2.product.get_comment` returns each review with its `order_sn`
 * (`FACT-V` 2026-12-05: fields comment_id, comment, buyer_username, order_sn,
 * item_id, model_id, create_time, rating_star, …). Reviews are listed per
 * item, so the caller passes the item ids on the candidate orders.
 *
 * Chaison, 2026-12-05: the follow-up is back on, but only for buyers who have
 * NOT rated. Before this, the receipt nudge was the single star ask, and 4 of
 * the last 28 orders (14%) left a review.
 */

/* ── Pure ───────────────────────────────────────────────────────────────── */

export interface ShopeeComment {
  order_sn?: string;
  rating_star?: number;
}

/** The set of order ids that carry at least one review. */
export function reviewedOrderSns(comments: ShopeeComment[]): Set<string> {
  const out = new Set<string>();
  for (const c of comments) {
    const sn = typeof c.order_sn === "string" ? c.order_sn.trim() : "";
    if (sn) out.add(sn);
  }
  return out;
}

export interface OrderWithItems {
  shopee_order_id: string;
  itemIds: number[];
}

/**
 * Split candidate orders three ways.
 * - `alreadyReviewed`: the buyer rated; never ask.
 * - `unchecked`: the review lookup failed for one of its items, or the order
 *   has no known item. We cannot prove the buyer has not rated, so the order
 *   waits for a later run instead of risking a second ask.
 * - `ask`: checked, no review.
 */
export function ordersToAsk<T extends OrderWithItems>(
  rows: T[],
  reviewed: Set<string>,
  failedItems: Set<number>,
): { ask: T[]; alreadyReviewed: T[]; unchecked: T[] } {
  const ask: T[] = [];
  const alreadyReviewed: T[] = [];
  const unchecked: T[] = [];
  for (const row of rows) {
    if (reviewed.has(row.shopee_order_id)) alreadyReviewed.push(row);
    else if (row.itemIds.length === 0 || row.itemIds.some((id) => failedItems.has(id))) unchecked.push(row);
    else ask.push(row);
  }
  return { ask, alreadyReviewed, unchecked };
}

/* ── Impure: talks to Shopee ────────────────────────────────────────────── */

/** Pages of 50 reviews read per item. 10 pages = 500 reviews, far above any listing today. */
const MAX_PAGES_PER_ITEM = 10;

/**
 * Read every review on the given items. An item whose lookup fails lands in
 * `failedItems` instead of throwing, so the caller can hold back just the
 * orders that depend on it.
 */
export async function fetchReviewedOrderSns(
  itemIds: number[],
): Promise<{ reviewed: Set<string>; failedItems: Set<number> }> {
  const { shopeeShopCall } = await import("./shopee-shop-call.ts");
  const comments: ShopeeComment[] = [];
  const failedItems = new Set<number>();

  for (const itemId of [...new Set(itemIds)]) {
    let cursor = "";
    try {
      for (let page = 0; page < MAX_PAGES_PER_ITEM; page++) {
        const res = await shopeeShopCall("/api/v2/product/get_comment", {
          item_id: String(itemId),
          cursor,
          page_size: "50",
        });
        if (res.error) throw new Error(`${res.error}: ${res.message ?? ""}`);
        const r = (res.response ?? {}) as {
          item_comment_list?: ShopeeComment[];
          more?: boolean;
          next_cursor?: string;
        };
        comments.push(...(r.item_comment_list ?? []));
        if (!r.more || !r.next_cursor) break;
        cursor = r.next_cursor;
        // Hit the page cap with more to read: the set is incomplete, so treat as failed.
        if (page === MAX_PAGES_PER_ITEM - 1) throw new Error("too many review pages");
      }
    } catch (err) {
      console.error(`[shopee-reviews] item ${itemId}: ${err instanceof Error ? err.message : String(err)}`);
      failedItems.add(itemId);
    }
  }

  return { reviewed: reviewedOrderSns(comments), failedItems };
}
