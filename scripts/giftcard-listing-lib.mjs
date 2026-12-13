/**
 * Pure helpers for scripts/giftcard-listing.mjs (UnpackCard gift cards on Shopee).
 * No network, no env, no files: scripts/giftcard-listing.test.mjs drives every case.
 *
 * Kept in step with GIFT_COIN_FACES in lib/unpackcard-giftcards.ts and the check
 * constraint in supabase/migrations/0017_unpackcard_giftcards.sql. UnpackCard answers
 * 400 for any other face, so a face outside this list is refused here, before a
 * buyer can pay for it.
 */

export const GIFT_COIN_FACES = [10, 25, 50, 100, 250, 500, 1000, 2000];

/** This shop's stock location id, read off a live model's stock_info_v2 (CHECKPOINT.md). */
export const SHOP_LOCATION_ID = "MYZ";

/** House rule R16: a virtual product runs 99999 stock. */
export const DEFAULT_STOCK = 99999;

/** The SKU each variation carries, so a mapping never depends on the option wording. */
export const faceSku = (coins) => `UPC-GC-${coins}`;

/** The variation option a buyer sees. */
export const faceOption = (coins) => `${coins.toLocaleString("en-US")} Coins`;

/**
 * The coin face a Shopee model stands for, or null when it cannot be told for sure.
 * The SKU wins (this script sets it); otherwise the model name must hold exactly one
 * number followed by "coin(s)" (or "syiling"), e.g. "100 Coins", "RM100 - 100 coins",
 * "1,000 Coins". Anything else is null, never a guess: a wrong face is a buyer paid
 * for one amount and credited another.
 */
export function faceFromModel(model) {
  const sku = typeof model?.model_sku === "string" ? model.model_sku.trim() : "";
  const skuHit = /^UPC-GC-(\d+)$/i.exec(sku);
  if (skuHit) {
    const n = Number(skuHit[1]);
    return GIFT_COIN_FACES.includes(n) ? n : null;
  }
  const name = typeof model?.model_name === "string" ? model.model_name : "";
  const hits = [...name.matchAll(/(\d{1,3}(?:,\d{3})+|\d+)\s*(?:coins?|syiling)\b/gi)];
  if (hits.length !== 1) return null;
  const n = Number(hits[0][1].replace(/,/g, ""));
  return GIFT_COIN_FACES.includes(n) ? n : null;
}

/** Parse --faces=10,25,50 (default: every face). Throws on anything UnpackCard does not issue. */
export function parseFaces(raw) {
  if (raw === undefined || raw === "") return [...GIFT_COIN_FACES];
  const faces = raw.split(",").map((s) => Number(s.trim()));
  for (const f of faces) {
    if (!GIFT_COIN_FACES.includes(f)) throw new Error(`--faces: ${f} is not a face UnpackCard issues (${GIFT_COIN_FACES.join(", ")})`);
  }
  if (new Set(faces).size !== faces.length) throw new Error("--faces: a face is listed twice");
  return faces.sort((a, b) => a - b);
}

/**
 * The ringgit price of one face. pricePerCoin is RM per coin (1 = face value, 1.1 = 10% over).
 * Rounded to the sen. Throws on a non-positive or absurd rate.
 */
export function facePrice(coins, pricePerCoin) {
  if (!Number.isFinite(pricePerCoin) || pricePerCoin <= 0 || pricePerCoin > 5) {
    throw new Error("--price-per-coin must be a number above 0 and at most 5 (RM per coin)");
  }
  return Math.round(coins * pricePerCoin * 100) / 100;
}

/** Parse --attr=100370:5576,101198:7058 into Shopee attribute_list entries. */
export function parseAttrs(raw) {
  if (raw === undefined || raw === "") return [];
  return raw.split(",").map((pair) => {
    const m = /^(\d+):(\d+)$/.exec(pair.trim());
    if (!m) throw new Error(`--attr: "${pair}" is not attribute_id:value_id`);
    return { attribute_id: Number(m[1]), attribute_value_list: [{ value_id: Number(m[2]) }] };
  });
}

/** Attributes the category marks mandatory that attrs does not fill. */
export function missingMandatory(attributeTree, attrs) {
  const have = new Set(attrs.map((a) => a.attribute_id));
  return (attributeTree ?? []).filter((a) => a?.mandatory === true && !have.has(a.attribute_id));
}

/** Leaf categories whose name looks like a voucher / gift card / game credit home. */
export function candidateCategories(categoryList) {
  const re = /voucher|gift ?card|top[- ]?up|game credit|e-?wallet|prepaid|digital|reload|game code|in-game/i;
  return (categoryList ?? [])
    .filter((c) => c && !c.has_children && re.test(`${c.original_category_name ?? ""} ${c.display_category_name ?? ""}`))
    .map((c) => ({ id: c.category_id, name: c.original_category_name ?? c.display_category_name, parent: c.parent_category_id }));
}

/** The init_tier_variation body: one tier "Coins", one model per face, each with its SKU. */
export function tierVariationBody(itemId, faces, pricePerCoin, stock = DEFAULT_STOCK) {
  return {
    item_id: itemId,
    tier_variation: [{ name: "Coins", option_list: faces.map((f) => ({ option: faceOption(f) })) }],
    model: faces.map((f, i) => ({
      tier_index: [i],
      original_price: facePrice(f, pricePerCoin),
      model_sku: faceSku(f),
      seller_stock: [{ location_id: SHOP_LOCATION_ID, stock }],
    })),
  };
}

/**
 * The giftcard_listings rows for an item's models. Every model must resolve to a face,
 * and no two models may claim the same face: otherwise null and the reasons, and nothing
 * is written. An item with no models maps as model_id 0 only when its name says a face.
 */
export function mappingRows(itemId, models, itemName) {
  const problems = [];
  const rows = [];
  const list = models?.length ? models : [{ model_id: 0, model_name: itemName ?? "", model_sku: "" }];
  const seen = new Map();
  for (const m of list) {
    const coins = faceFromModel(m);
    if (coins === null) {
      problems.push(`model ${m.model_id} "${m.model_name ?? ""}" does not name one face we issue`);
      continue;
    }
    if (seen.has(coins)) problems.push(`models ${seen.get(coins)} and ${m.model_id} both say ${coins} coins`);
    seen.set(coins, m.model_id);
    rows.push({ item_id: String(itemId), model_id: String(m.model_id ?? 0), coins });
  }
  return problems.length ? { rows: null, problems } : { rows, problems };
}
