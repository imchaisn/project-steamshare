/**
 * create-giftcard-listings.mjs  (2026-12-13)
 * Create the Unpackcard gift-card listings in the SECOND Shopee shop from a
 * listing pack, then write the item/model -> coins mapping that
 * scripts/seed-giftcard-listings.mjs loads into giftcard_listings.
 *
 * The pack (listings.json + images) lives OUTSIDE this public repo. Shape:
 * see listings.json in the pack folder (title, image, options[{coins,label,price}]).
 *
 *   node --env-file=.env.local scripts/create-giftcard-listings.mjs --shop=<shop_id> --pack=<dir>
 *       DRY RUN: checks the shop, the category and the pack, prints every
 *       payload. Uploads nothing, creates nothing.
 *   ... --apply
 *       Uploads images, creates each listing as an UNLIST draft (publish it
 *       from Seller Centre after a look), adds the coin options, writes
 *       <pack>/giftcard-listings.json and loads it into giftcard_listings
 *       over the service-role REST API (no DB password needed).
 *
 * Safety:
 * - REFUSES Steamshare's own shop (SHOPEE_PRIMARY_SHOP_ID, else the shop
 *   authorized first). Owner decision 2026-12-11: no gift card listing ever
 *   on the Steamshare shop, and Shopee bans the same listing in two shops.
 * - Idempotent: created item ids are kept in <pack>/created-items.json and a
 *   re-run skips those listings.
 * - Never refreshes a token unless --allow-refresh is given. Refreshing is
 *   only safe while the gift shop has no live traffic of its own (the
 *   refresh token is single-use; racing the live app would kill its auth).
 */
import crypto from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const APPLY = process.argv.includes("--apply");
const ALLOW_REFRESH = process.argv.includes("--allow-refresh");
// Owner decision 2026-12-13 (overrides the 2026-12-11 rule FOR NOW): list the
// gift cards in Steamshare's own shop until shop 2 is approved, then move them
// (unlist here before creating them in shop 2: Shopee bans duplicates).
const ALLOW_PRIMARY = process.argv.includes("--allow-primary-shop");
const SHOP_ID = Number(arg("shop"));
const PACK = arg("pack") ? resolve(arg("pack")) : "";
if (!Number.isSafeInteger(SHOP_ID) || SHOP_ID <= 0 || !PACK) {
  console.error("Usage: --shop=<shop_id> --pack=<listing pack dir> [--apply] [--allow-refresh] [--allow-primary-shop]");
  process.exit(1);
}

const env = (n) => {
  const v = process.env[n];
  if (!v) { console.error(`Missing ${n}. Run with --env-file=.env.local`); process.exit(1); }
  return v;
};
const SU = env("NEXT_PUBLIC_SUPABASE_URL");
const SK = env("SUPABASE_SERVICE_ROLE_KEY");
const PARTNER_ID = env("SHOPEE_PARTNER_ID");
const PARTNER_KEY = env("SHOPEE_PARTNER_KEY");
const KEY = Buffer.from(env("ACCOUNTS_ENCRYPTION_KEY"), "base64");
const HOST = "https://partner.shopeemobile.com";
const FACES = [10, 25, 50, 100, 250, 500, 1000, 2000]; // UnpackCard's GIFT_CARD_VALUES

// ── Pack ─────────────────────────────────────────────────────────────────
const pack = JSON.parse(readFileSync(join(PACK, "listings.json"), "utf8"));
const problems = [];
for (const l of pack.listings) {
  if (l.title.length < 20 || l.title.length > 120) problems.push(`${l.key}: title must be 20-120 chars`);
  if (/pok[eé]mon/i.test(l.title)) problems.push(`${l.key}: no "Pokemon" in titles (trademark)`);
  if (!existsSync(join(PACK, l.image))) problems.push(`${l.key}: missing ${l.image}`);
  const prices = l.options.map((o) => o.price);
  if (Math.max(...prices) / Math.min(...prices) > 5) problems.push(`${l.key}: option prices differ by more than 5x`);
  for (const o of l.options) {
    if (!FACES.includes(o.coins)) problems.push(`${l.key}: ${o.coins} is not a coin amount UnpackCard issues`);
    if (!(o.price > 0)) problems.push(`${l.key}: bad price for ${o.coins}`);
    if (o.label.length > 20) problems.push(`${l.key}: option label over 20 chars`);
  }
}
for (const p of pack.shared_images ?? []) if (!existsSync(join(PACK, p))) problems.push(`missing ${p}`);
if (pack.description.length < 20 || pack.description.length > 3000) problems.push("description must be 20-3000 chars");
if (problems.length) { console.error("Pack problems:\n- " + problems.join("\n- ")); process.exit(1); }

// ── Shop + token ─────────────────────────────────────────────────────────
const rest = async (path, init = {}) => {
  const r = await fetch(`${SU}/rest/v1/${path}`, { ...init, headers: { apikey: SK, Authorization: `Bearer ${SK}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const text = await r.text();
  if (!r.ok) throw new Error(`supabase ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
};
const rows = await rest("shopee_auth?select=shop_id,authorized_at,access_token_enc,refresh_token_enc,access_token_expires_at");
const primary = Number(process.env.SHOPEE_PRIMARY_SHOP_ID) ||
  Number([...rows].sort((a, b) => Date.parse(a.authorized_at) - Date.parse(b.authorized_at))[0]?.shop_id);
if (SHOP_ID === primary && ALLOW_PRIMARY) {
  console.log(`NOTE: ${SHOP_ID} is Steamshare's own shop; allowed by --allow-primary-shop (owner, 2026-12-13, temporary).`);
} else if (SHOP_ID === primary) {
  console.error(`REFUSING: ${SHOP_ID} is Steamshare's own shop. Gift cards go in the second shop only.`);
  process.exit(1);
}
const row = rows.find((r) => Number(r.shop_id) === SHOP_ID);
if (!row) {
  console.error(`Shop ${SHOP_ID} is not authorized yet. Shops on file: ${rows.map((r) => r.shop_id).join(", ")}.`);
  process.exit(1);
}
const decrypt = (b64) => {
  const raw = Buffer.from(b64, "base64");
  const body = raw.subarray(12);
  const d = crypto.createDecipheriv("aes-256-gcm", KEY, raw.subarray(0, 12));
  d.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]).toString("utf8");
};
const encrypt = (text) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]).toString("base64");
};
let TOKEN = decrypt(row.access_token_enc);
if (Date.parse(row.access_token_expires_at) - Date.now() < 5 * 60_000) {
  if (!ALLOW_REFRESH) {
    console.error("Shop 2's access token has expired. Re-run with --allow-refresh (safe while shop 2 has no live orders).");
    process.exit(1);
  }
  const path = "/api/v2/auth/access_token/get";
  const ts = Math.floor(Date.now() / 1000);
  const sign = crypto.createHmac("sha256", PARTNER_KEY).update(`${PARTNER_ID}${path}${ts}`).digest("hex");
  const res = await (await fetch(`${HOST}${path}?partner_id=${PARTNER_ID}&timestamp=${ts}&sign=${sign}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: decrypt(row.refresh_token_enc), partner_id: Number(PARTNER_ID), shop_id: SHOP_ID }),
  })).json();
  if (res.error) { console.error(`refresh failed: ${res.error} ${res.message}`); process.exit(1); }
  await rest(`shopee_auth?shop_id=eq.${SHOP_ID}`, {
    method: "PATCH",
    body: JSON.stringify({
      access_token_enc: encrypt(res.access_token), refresh_token_enc: encrypt(res.refresh_token),
      access_token_expires_at: new Date(Date.now() + res.expire_in * 1000).toISOString(),
      refresh_token_expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
      updated_at: new Date().toISOString(),
    }),
  });
  TOKEN = res.access_token;
  console.log("Shop 2 token refreshed and saved.");
}

const signed = (path) => {
  const ts = Math.floor(Date.now() / 1000);
  const sign = crypto.createHmac("sha256", PARTNER_KEY).update(`${PARTNER_ID}${path}${ts}${TOKEN}${SHOP_ID}`).digest("hex");
  return new URLSearchParams({ partner_id: PARTNER_ID, timestamp: String(ts), access_token: TOKEN, shop_id: String(SHOP_ID), sign });
};
const apiGet = async (path, extra = {}) => {
  const q = signed(path);
  for (const [k, v] of Object.entries(extra)) q.set(k, String(v));
  return (await fetch(`${HOST}${path}?${q}`)).json();
};
const apiPost = async (path, body) =>
  (await fetch(`${HOST}${path}?${signed(path)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const upload = async (file) => {
  const form = new FormData();
  form.set("image", new Blob([readFileSync(file)]), file.split(/[\\/]/).pop());
  const r = await (await fetch(`${HOST}/api/v2/media_space/upload_image?${signed("/api/v2/media_space/upload_image")}`, { method: "POST", body: form })).json();
  const id = r.response?.image_info?.image_id ?? r.response?.image_info_list?.[0]?.image_info?.image_id;
  if (r.error || !id) throw new Error(`upload_image ${file}: ${r.error} ${r.message ?? ""}`);
  return id;
};

// ── Checks against the live shop ─────────────────────────────────────────
const info = await apiGet("/api/v2/shop/get_shop_info");
if (info.error) { console.error(`get_shop_info: ${info.error} ${info.message}`); process.exit(1); }
console.log(`Shop ${SHOP_ID}: "${info.shop_name}" region ${info.region} status ${info.status}`);
const cats = await apiGet("/api/v2/product/get_category", { language: "en" });
const cat = (cats.response?.category_list ?? []).find((c) => c.category_id === pack.category_id);
if (!cat || cat.has_children || cat.original_category_name !== pack.category_name) {
  console.error(`Category ${pack.category_id} is not the leaf "${pack.category_name}" in this shop. Refusing.`);
  process.exit(1);
}
const channels = await apiGet("/api/v2/logistics/get_channel_list");
const vg = (channels.response?.logistics_channel_list ?? []).find((c) => c.logistics_channel_id === 21003);
if (!vg?.enabled) {
  console.error("The Virtual Goods channel (21003) is not switched on for this shop. Turn it on in Seller Centre > Shipping Settings (needs a Registered Business), then re-run.");
  process.exit(1);
}
console.log(`Category ${pack.category_id} "${cat.display_category_name}" OK; Virtual Goods channel on.`);

// ── Build + (maybe) create ───────────────────────────────────────────────
const statePath = join(PACK, "created-items.json");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const mapping = [];

for (const l of pack.listings) {
  const minPrice = Math.min(...l.options.map((o) => o.price));
  const payload = {
    item_name: l.title,
    description: pack.description,
    category_id: pack.category_id,
    original_price: minPrice,
    seller_stock: [{ stock: pack.stock_per_option }],
    weight: 0.01,
    dimension: { package_length: 1, package_width: 1, package_height: 1 },
    brand: { brand_id: 0, original_brand_name: "NoBrand" },
    logistic_info: [{ logistic_id: 21003, enabled: true }],
    condition: "NEW",
    item_status: "UNLIST",
    attribute_list: [
      { attribute_id: 100745, attribute_value_list: [{ value_id: 3806 }] }, // Voucher Form: Digital
      { attribute_id: 102370, attribute_value_list: [{ value_id: 16872 }] }, // Certification/License: No
    ],
    image: { image_id_list: ["<main image>", ...(pack.shared_images ?? []).map(() => "<shared image>")] },
  };
  const tiers = {
    tier_variation: [{ name: "Coins", option_list: l.options.map((o) => ({ option: o.label })) }],
    model: l.options.map((o, i) => ({ tier_index: [i], original_price: o.price, seller_stock: [{ stock: pack.stock_per_option }], model_sku: `UPC-GIFT-${o.coins}` })),
  };

  if (!APPLY) {
    console.log(`\n── ${l.key} (dry run) ──`);
    console.log(JSON.stringify({ ...payload, description: `${pack.description.length} chars` }, null, 2));
    console.log("options:", l.options.map((o) => `${o.label} RM${o.price}`).join(", "));
    continue;
  }

  let itemId = state[l.key];
  if (!itemId) {
    payload.image.image_id_list = [await upload(join(PACK, l.image)), ...(await Promise.all((pack.shared_images ?? []).map((p) => upload(join(PACK, p)))))];
    const created = await apiPost("/api/v2/product/add_item", payload);
    if (created.error) { console.error(`add_item ${l.key}: ${created.error} ${created.message}`); process.exit(1); }
    itemId = String(created.response.item_id);
    state[l.key] = itemId;
    writeFileSync(statePath, JSON.stringify(state, null, 2));
    console.log(`${l.key}: created item ${itemId} (UNLIST draft)`);
    const tv = await apiPost("/api/v2/product/init_tier_variation", { item_id: Number(itemId), ...tiers });
    if (tv.error) { console.error(`init_tier_variation ${l.key}: ${tv.error} ${tv.message} — item ${itemId} exists without options; fix in Seller Centre or delete it and re-run.`); process.exit(1); }
  } else {
    console.log(`${l.key}: already created as item ${itemId}, reading its options`);
  }
  // A fresh init_tier_variation can take a few seconds to show in get_model_list.
  let models;
  for (let tries = 0; tries < 6; tries++) {
    models = await apiGet("/api/v2/product/get_model_list", { item_id: itemId });
    if (models.error) { console.error(`get_model_list ${l.key}: ${models.error} ${models.message}`); process.exit(1); }
    if (models.response?.tier_variation?.length && models.response?.model?.length) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (!models.response?.tier_variation?.length) {
    console.error(`${l.key}: item ${itemId} still shows no coin options. Raw: ${JSON.stringify(models.response)}`);
    process.exit(1);
  }
  const labels = models.response.tier_variation[0].option_list.map((o) => o.option);
  for (const m of models.response.model) {
    const label = labels[m.tier_index[0]];
    const opt = l.options.find((o) => o.label === label);
    if (!opt) { console.error(`${l.key}: option "${label}" is not in the pack`); process.exit(1); }
    mapping.push({ itemId, modelId: String(m.model_id), coins: opt.coins, note: `${l.key} ${label}` });
  }
}

if (APPLY) {
  const out = join(PACK, "giftcard-listings.json");
  writeFileSync(out, JSON.stringify({ listings: mapping }, null, 2));
  console.log(`\nWrote ${mapping.length} mappings to ${out}`);

  // Load the mapping straight into giftcard_listings through the service-role
  // REST API (no DB password needed). Same rules as seed-giftcard-listings.mjs:
  // an item already mapped to a GAME is refused; re-runs upsert.
  const ids = [...new Set(mapping.map((m) => m.itemId))];
  const games = await rest(`shopee_listings?select=item_id,model_id&item_id=in.(${ids.join(",")})`);
  if (games.length) {
    console.error(`REFUSING to map: ${games.map((g) => g.item_id).join(", ")} already sell a game in shopee_listings.`);
    process.exit(1);
  }
  await rest("giftcard_listings?on_conflict=item_id,model_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(mapping.map((m) => ({ item_id: m.itemId, model_id: m.modelId, coins: m.coins }))),
  });
  const back = await rest(`giftcard_listings?select=item_id,model_id,coins&item_id=in.(${ids.join(",")})`);
  console.log(`giftcard_listings now maps ${back.length} options: ${back.map((b) => `${b.coins}`).join(", ")} coins`);
  console.log("Last step: publish the drafts in Seller Centre (My Products > Unlisted).");
}
