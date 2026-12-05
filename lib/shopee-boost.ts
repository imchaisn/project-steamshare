/**
 * Shopee "Bump" (boost_item) automation.
 *
 * Shopee lets a shop bump up to 5 listings to the top of their category, each
 * for a 4-hour cooldown. `FACT-V` 2026-12-05: `v2.product.boost_item` and
 * `get_boosted_list` both answer on this shop; a boosted item reports
 * `cool_down_second: 14400`. Before this, no listing was ever bumped.
 *
 * Policy: the 2 best sellers always hold a slot (they convert the traffic),
 * and the other slots rotate through the rest of the catalogue, one 4-hour
 * window at a time, so every listing gets a turn. Stateless: the rotation is
 * keyed on the clock, so overlapping or skipped runs cannot drift it.
 *
 * Kill switch: disable the "Shopee bump" workflow in the Actions tab.
 */

export const BOOST_SLOTS = 5;
const ANCHOR_SLOTS = 2;
const WINDOW_MS = 4 * 3_600_000;

export interface BoostCandidate {
  itemId: number;
  sale: number;
  views: number;
}

/** Pure: which listings to bump now, given what is still cooling down. */
export function pickItemsToBoost(
  listings: BoostCandidate[],
  coolingDown: number[],
  nowMs: number,
): number[] {
  const busy = new Set(coolingDown.map(Number));
  const free = BOOST_SLOTS - busy.size;
  if (free <= 0) return [];

  const anchors = [...listings]
    .filter((l) => l.sale > 0)
    .sort((a, b) => b.sale - a.sale || b.views - a.views)
    .slice(0, ANCHOR_SLOTS)
    .map((l) => l.itemId);
  const anchorSet = new Set(anchors);

  const rest = listings
    .map((l) => l.itemId)
    .filter((id) => !anchorSet.has(id))
    .sort((a, b) => a - b);
  const rotating = BOOST_SLOTS - anchors.length;
  const start = rest.length ? (Math.floor(nowMs / WINDOW_MS) * rotating) % rest.length : 0;
  const rotated = [...rest.slice(start), ...rest.slice(0, start)];

  const picked: number[] = [];
  for (const id of [...anchors, ...rotated]) {
    if (picked.length >= free) break;
    if (!busy.has(id) && !picked.includes(id)) picked.push(id);
  }
  return picked;
}

/* ── Impure: talks to Shopee ─────────────────────────────────────────────── */

type ShopeeJson = { error?: string; message?: string; response?: Record<string, unknown> };

async function shopee(path: string, params: Record<string, string>, body?: unknown): Promise<ShopeeJson> {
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

export interface BoostSummary {
  ok: boolean;
  dryRun: boolean;
  coolingDown: number[];
  picked: number[];
  boosted: number[];
  note?: string;
}

export async function runBoost(opts: { dryRun: boolean; nowMs?: number }): Promise<BoostSummary> {
  const out: BoostSummary = { ok: true, dryRun: opts.dryRun, coolingDown: [], picked: [], boosted: [] };

  const boostedList = await shopee("/api/v2/product/get_boosted_list", {});
  if (boostedList.error) return { ...out, ok: false, note: `get_boosted_list: ${boostedList.error}` };
  const boostedItems = (boostedList.response?.item_list ?? []) as Array<{ item_id: number; cool_down_second: number }>;
  out.coolingDown = boostedItems.filter((i) => i.cool_down_second > 0).map((i) => Number(i.item_id));
  if (out.coolingDown.length >= BOOST_SLOTS) return { ...out, note: "all slots busy" };

  const ids: number[] = [];
  for (let offset = 0; ; ) {
    const page = await shopee("/api/v2/product/get_item_list", {
      offset: String(offset),
      page_size: "100",
      item_status: "NORMAL",
    });
    if (page.error) return { ...out, ok: false, note: `get_item_list: ${page.error}` };
    for (const it of (page.response?.item ?? []) as Array<{ item_id: number }>) ids.push(Number(it.item_id));
    if (!page.response?.has_next_page) break;
    offset = Number(page.response.next_offset);
  }

  const listings: BoostCandidate[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const extra = await shopee("/api/v2/product/get_item_extra_info", {
      item_id_list: ids.slice(i, i + 50).join(","),
    });
    if (extra.error) return { ...out, ok: false, note: `get_item_extra_info: ${extra.error}` };
    for (const it of (extra.response?.item_list ?? []) as Array<{ item_id: number; sale?: number; views?: number }>) {
      listings.push({ itemId: Number(it.item_id), sale: it.sale ?? 0, views: it.views ?? 0 });
    }
  }

  out.picked = pickItemsToBoost(listings, out.coolingDown, opts.nowMs ?? Date.now());
  if (opts.dryRun || out.picked.length === 0) return out;

  const r = await shopee("/api/v2/product/boost_item", {}, { item_id_list: out.picked });
  if (r.error) return { ...out, ok: false, note: `boost_item: ${r.error} ${r.message ?? ""}`.trim() };
  const success = (r.response?.success_list as { item_id_list?: number[] } | undefined)?.item_id_list ?? [];
  out.boosted = success.map(Number);
  const failures = r.response?.failure_list;
  if (Array.isArray(failures) && failures.length) out.note = `some failed: ${JSON.stringify(failures).slice(0, 300)}`;
  return out;
}
