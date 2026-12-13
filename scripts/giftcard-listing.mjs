/**
 * giftcard-listing.mjs - the UnpackCard gift card listing on Shopee, end to end from one script.
 *
 * Added 2026-12-13. The webhook side (migration 0017, SHOPEE_GIFTCARDS, docs/order-fulfillment-sop.md
 * "Gift cards (UnpackCard)") was already built; what was still by hand was making the listing and
 * writing giftcard-listings.json for seed-giftcard-listings.mjs. This does both, and checks go-live.
 *
 * FOUR MODES. Every write is DRY RUN unless --apply is passed.
 *
 *   node --env-file=.env.local scripts/giftcard-listing.mjs --check
 *       Read only. Is migration 0017 applied? Which gift card listings are mapped? Does UnpackCard
 *       accept UNPACKCARD_GIFT_SELLER_KEY (a read of a made-up order, POST /api/giftcodes/order,
 *       which issues nothing)? What do SHOPEE_GIFTCARDS / SHOPEE_AUTO_SHIP say in THIS env file?
 *       (Vercel production can differ: it is what the live webhook uses.)
 *
 *   node --env-file=.env.local scripts/giftcard-listing.mjs --categories
 *       Read only. Leaf categories whose name looks like vouchers / gift cards / game credit, so a
 *       human picks the category. This script never guesses one: a wrong category is a listing that
 *       never shows up in search, or one Shopee takes down.
 *
 *   node --env-file=.env.local scripts/giftcard-listing.mjs --create --category=<id> --price-per-coin=<RM>
 *        [--faces=10,25,50,100,250,500,1000,2000] [--attr=<attribute_id>:<value_id>,...]
 *        [--packet=docs/publish-packets/unpackcard-giftcard.md] [--images=brand] [--apply]
 *       Dry run prints the add_item and init_tier_variation bodies and any mandatory attribute
 *       the category still needs. --apply uploads the images, creates ONE listing as an UNLIST
 *       draft (never live), adds one variation per face (SKU UPC-GC-<coins>), then maps it
 *       exactly as --map does. Putting it live is a human's press in Seller Centre.
 *       --price-per-coin is RM per coin and has no default on purpose: 1 sells at face value,
 *       1.1 is 10% over it to cover Shopee's fees. That is a pricing call, not this script's.
 *
 *   node --env-file=.env.local scripts/giftcard-listing.mjs --map=<item_id> [--apply]
 *       For a listing made by hand in Seller Centre too. Reads its variations, works out each one's
 *       face (SKU UPC-GC-<coins>, else exactly one "<n> Coins" in the variation name) and, with
 *       --apply, upserts giftcard_listings. Refuses if any variation's face is unclear, if two
 *       claim one face, or if the item is already mapped to a GAME in shopee_listings.
 *
 * Images: <images>/unpackcard-giftcard-banner-1.png ... -9 (PNG or JPG, under 10MB each, at least 1).
 * Packet: a "## 1. TITLE" and a "## 3. DESCRIPTION" fenced block, the same shape create-listing.mjs reads.
 * Both live outside git here (/docs/publish-packets/ and /brand/*.png are ignored): this repo is public.
 *
 * NEVER REFRESHES THE SHOPEE TOKEN, for the reason create-listing.mjs gives (single-use rotating
 * refresh token; racing the live app kills shop auth). If it has expired, run shopee-listings.mjs first.
 *
 * UNVERIFIED AGAINST THE LIVE API (open.shopee.com is not fetchable from where this was written):
 * the init_tier_variation body shape (tier_variation[].option_list[].option, model[].tier_index /
 * original_price / model_sku / seller_stock). add_item's shape is copied from create-listing.mjs,
 * which IS proven (FACT-V 2026-09-08). If init_tier_variation fails after add_item succeeded, the
 * draft exists with no variations: fix and re-run with --reuse-item=<item_id>, or delete it with
 * `create-listing.mjs --undo=<item_id> --apply`.
 */

import { readFileSync, statSync, readdirSync, existsSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import crypto from "node:crypto";

import {
  candidateCategories,
  facePrice,
  mappingRows,
  missingMandatory,
  parseAttrs,
  parseFaces,
  tierVariationBody,
  DEFAULT_STOCK,
  SHOP_LOCATION_ID,
} from "./giftcard-listing-lib.mjs";

const ROOT = join(import.meta.dirname, "..");
const ARGV = process.argv.slice(2);
const APPLY = ARGV.includes("--apply");
const has = (flag) => ARGV.includes(`--${flag}`);
const arg = (name) => {
  const hit = ARGV.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};

const MODE = has("check") ? "check" : has("categories") ? "categories" : has("create") ? "create" : arg("map") ? "map" : null;
if (!MODE) {
  fail(
    "Usage:\n" +
      "  --check\n" +
      "  --categories\n" +
      "  --create --category=<id> --price-per-coin=<RM> [--faces=...] [--attr=id:value,...] [--apply]\n" +
      "  --map=<item_id> [--apply]\n" +
      "Run with: node --env-file=.env.local scripts/giftcard-listing.mjs ...",
  );
}

// ── Env ───────────────────────────────────────────────────────────────────
const env = (name) => process.env[name] || fail(`Missing ${name}. Run with --env-file=.env.local`);
const SUPABASE_URL = env("NEXT_PUBLIC_SUPABASE_URL");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const sbHeaders = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };

async function rest(path, init = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...sbHeaders, ...(init.headers ?? {}) } });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

// ── --check (no Shopee call at all) ─────────────────────────────────────
if (MODE === "check") {
  let problems = 0;
  const bad = (msg) => {
    problems++;
    console.log(`  ✗ ${msg}`);
  };
  console.log("Gift card go-live check (read only)\n");

  const gl = await rest("giftcard_listings?select=item_id,model_id,coins&order=coins");
  if (!gl.ok) {
    bad(
      gl.body?.code === "PGRST205"
        ? "migration 0017 is NOT applied (giftcard_listings does not exist). Apply supabase/migrations/0017_unpackcard_giftcards.sql in the SQL editor."
        : `could not read giftcard_listings: HTTP ${gl.status} ${gl.body?.message ?? ""}`,
    );
  } else {
    console.log("  ✓ migration 0017 applied");
    if (!gl.body.length) bad("no gift card listing is mapped yet (run --create or --map)");
    else {
      console.log(`  ✓ ${gl.body.length} mapped variation(s):`);
      for (const r of gl.body) console.log(`      item ${r.item_id} model ${r.model_id} -> ${r.coins} coins`);
    }
  }

  const apiUrl = (process.env.UNPACKCARD_API_URL || "https://www.unpackcard.com").replace(/\/+$/, "");
  const key = process.env.UNPACKCARD_GIFT_SELLER_KEY;
  if (!key) bad("UNPACKCARD_GIFT_SELLER_KEY is empty in this env file");
  else {
    // A read of an order id no Shopee order can have: issues nothing, writes nothing.
    try {
      const res = await fetch(`${apiUrl}/api/giftcodes/order`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ order: "GOLIVE-CHECK" }),
        redirect: "manual",
      });
      if (res.status === 200) console.log(`  ✓ UnpackCard (${apiUrl}) accepts the seller key`);
      else if (res.status === 401)
        bad("UnpackCard refuses the seller key (401): its hash is not in gift_code_sellers, or that seller is switched off");
      else if (res.status >= 300 && res.status < 400)
        bad(`${apiUrl} redirects (${res.status}). Use the www host: a POST carrying the key does not survive a redirect`);
      else bad(`UnpackCard answered HTTP ${res.status} to a read`);
    } catch (e) {
      bad(`could not reach ${apiUrl}: ${e instanceof Error ? e.message : e}`);
    }
  }

  const flag = (name) => process.env[name] ?? "(unset)";
  console.log(`\n  This env file: SHOPEE_GIFTCARDS=${flag("SHOPEE_GIFTCARDS")}  SHOPEE_AUTO_SHIP=${flag("SHOPEE_AUTO_SHIP")}`);
  console.log("  The live webhook reads Vercel production, not this file, and only after a redeploy.");
  console.log(
    "  This check cannot see UnpackCard's GIFT_CODE_DERIVE_SECRET; without it every paid order gets 503 not_configured,",
  );
  console.log("  which the first real test purchase (SOP go-live step 5) shows at once.");
  console.log(problems ? `\n${problems} thing(s) to fix before SHOPEE_GIFTCARDS=true.` : "\nAll clear on this side.");
  process.exit(problems ? 1 : 0);
}

// ── Shopee auth (stored token only, never refreshed) ────────────────────
const PARTNER_ID = env("SHOPEE_PARTNER_ID");
const PARTNER_KEY = env("SHOPEE_PARTNER_KEY");
const ENC_KEY = Buffer.from(env("ACCOUNTS_ENCRYPTION_KEY"), "base64");
const HOST = "https://partner.shopeemobile.com";

function decrypt(b64) {
  const raw = Buffer.from(b64, "base64");
  const iv = raw.subarray(0, 12);
  const rest_ = raw.subarray(12);
  const d = crypto.createDecipheriv("aes-256-gcm", ENC_KEY, iv);
  d.setAuthTag(rest_.subarray(rest_.length - 16));
  return Buffer.concat([d.update(rest_.subarray(0, rest_.length - 16)), d.final()]).toString("utf8");
}

const authRows = await rest("shopee_auth?select=shop_id,access_token_enc,access_token_expires_at");
const auth = authRows.ok ? authRows.body?.[0] : null;
if (!auth) fail("No shopee_auth row. Authorize the shop first.");
const msLeft = new Date(auth.access_token_expires_at).getTime() - Date.now();
if (!Number.isFinite(msLeft) || msLeft <= 60_000) {
  fail(
    `Stored Shopee access_token expired or expiring (${auth.access_token_expires_at}). REFUSING to refresh it here.\n` +
      "Run: node --env-file=.env.local scripts/shopee-listings.mjs   (it refreshes), then re-run this.",
  );
}
const TOKEN = decrypt(auth.access_token_enc);
const SHOP_ID = auth.shop_id;

function signed(path) {
  const ts = Math.floor(Date.now() / 1000);
  const sign = crypto.createHmac("sha256", PARTNER_KEY).update(`${PARTNER_ID}${path}${ts}${TOKEN}${SHOP_ID}`).digest("hex");
  return new URLSearchParams({ partner_id: PARTNER_ID, timestamp: String(ts), access_token: TOKEN, shop_id: String(SHOP_ID), sign });
}
const apiGet = async (path, extra = {}) => {
  const q = signed(path);
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return (await fetch(`${HOST}${path}?${q}`)).json();
};
const apiPost = async (path, body) =>
  (await fetch(`${HOST}${path}?${signed(path)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const apiUploadImage = async (filePath) => {
  const form = new FormData();
  form.set("image", new Blob([readFileSync(filePath)]), filePath.split(/[\\/]/).pop());
  const path = "/api/v2/media_space/upload_image";
  return (await fetch(`${HOST}${path}?${signed(path)}`, { method: "POST", body: form })).json();
};

// ── --categories ────────────────────────────────────────────────────────
if (MODE === "categories") {
  const cat = await apiGet("/api/v2/product/get_category", { language: "en" });
  if (cat.error) fail(`get_category failed: ${cat.error} ${cat.message ?? ""}`);
  const all = cat.response?.category_list ?? [];
  const byId = new Map(all.map((c) => [c.category_id, c]));
  const pathOf = (c) => {
    const names = [];
    for (let n = c; n; n = byId.get(n.parent_category_id)) names.unshift(n.original_category_name);
    return names.join(" > ");
  };
  const hits = candidateCategories(all);
  if (!hits.length) console.log("No leaf category name matched. Look in Seller Centre's category picker by hand.");
  for (const h of hits) console.log(`  ${String(h.id).padEnd(8)} ${pathOf(byId.get(h.id))}`);
  console.log("\nPick one, then: --create --category=<id> --price-per-coin=<RM>");
  process.exit(0);
}

// ── mapping (shared by --map and the end of --create --apply) ─────────────
async function mapItem(itemId, write) {
  const base = await apiGet("/api/v2/product/get_item_base_info", { item_id_list: String(itemId) });
  const item = base.response?.item_list?.[0];
  if (base.error || !item) fail(`get_item_base_info failed for ${itemId}: ${base.error ?? "no such item in this shop"} ${base.message ?? ""}`);

  const models = item.has_model ? (await apiGet("/api/v2/product/get_model_list", { item_id: String(itemId) })).response?.model ?? [] : [];
  const { rows, problems } = mappingRows(itemId, models, item.item_name);
  console.log(`\nItem ${itemId} "${item.item_name}" (${item.item_status})`);
  if (!rows) fail(`Refusing to map:\n  - ${problems.join("\n  - ")}\nName each variation "<n> Coins" (or set its SKU to UPC-GC-<n>) and re-run.`);
  for (const r of rows) console.log(`  model ${r.model_id.padEnd(15)} -> ${r.coins} coins`);

  const game = await rest(`shopee_listings?select=item_id,model_id&item_id=eq.${encodeURIComponent(String(itemId))}`);
  if (game.ok && game.body?.length) fail(`Item ${itemId} is already mapped to a GAME in shopee_listings. One listing must be one product.`);

  if (!write) {
    console.log("DRY RUN - giftcard_listings not written. Re-run with --apply.");
    return;
  }
  const up = await rest("giftcard_listings?on_conflict=item_id,model_id", {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify(rows),
  });
  if (!up.ok) {
    fail(
      up.body?.code === "PGRST205"
        ? "giftcard_listings does not exist: apply migration 0017 first."
        : `giftcard_listings upsert failed: HTTP ${up.status} ${up.body?.message ?? ""}`,
    );
  }
  // Read back: the webhook trusts this table, so prove it holds what was meant.
  const back = await rest(`giftcard_listings?select=model_id,coins&item_id=eq.${encodeURIComponent(String(itemId))}`);
  const got = new Map((back.body ?? []).map((r) => [String(r.model_id), r.coins]));
  const wrong = rows.filter((r) => got.get(r.model_id) !== r.coins);
  if (wrong.length) fail(`Read-back mismatch for model(s) ${wrong.map((r) => r.model_id).join(", ")}. Check giftcard_listings by hand.`);
  console.log(`Mapped and read back: ${rows.length} variation(s). A paid order on this item now gets UnpackCard codes once SHOPEE_GIFTCARDS=true.`);
}

if (MODE === "map") {
  const itemId = arg("map");
  if (!/^\d+$/.test(itemId)) fail(`--map expects a numeric item_id, got ${JSON.stringify(itemId)}`);
  await mapItem(itemId, APPLY);
  process.exit(0);
}

// ── --create ────────────────────────────────────────────────────────────
const CATEGORY = Number(arg("category"));
if (!Number.isInteger(CATEGORY) || CATEGORY <= 0) fail("--create needs --category=<id>. Run --categories to see the candidates.");
const PRICE_PER_COIN = Number(arg("price-per-coin"));
let faces, attrs;
try {
  faces = parseFaces(arg("faces"));
  facePrice(faces[0], PRICE_PER_COIN); // validates the rate
  attrs = parseAttrs(arg("attr"));
} catch (e) {
  fail(e.message);
}

const resolvePath = (p) => (isAbsolute(p) ? p : join(ROOT, p));
const PACKET = resolvePath(arg("packet") ?? "docs/publish-packets/unpackcard-giftcard.md");
const IMAGES_DIR = resolvePath(arg("images") ?? "brand");

let packet;
try {
  packet = readFileSync(PACKET, "utf8");
} catch {
  fail(`No packet at ${PACKET}.`);
}
const block = (re) => {
  const m = re.exec(packet);
  if (!m) return null;
  const fence = /```[^\n]*\n([\s\S]*?)```/.exec(packet.slice(m.index + m[0].length));
  return fence ? fence[1].replace(/\s+$/, "") : null;
};
const title = block(/^##\s*1\.\s*TITLE/m);
const description = block(/^##\s*3\.\s*DESCRIPTION/m);
if (!title || !description) fail(`${PACKET} needs a "## 1. TITLE" and a "## 3. DESCRIPTION" fenced block.`);
if (title.length > 120) fail(`TITLE is ${title.length} chars, over this shop's 120-char house cap.`);
// Shopee listings may not send buyers off-platform; the redeem link goes in the chat message only.
if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|my|net|space|io|app)\b/i.test(`${title}\n${description}`)) {
  fail("TITLE or DESCRIPTION holds a web address. Keep links out of the listing; the delivery message carries the redeem link.");
}

const images = existsSync(IMAGES_DIR)
  ? readdirSync(IMAGES_DIR)
      .filter((f) => /^unpackcard-giftcard-banner-[1-9]\.(png|jpe?g)$/i.test(f))
      .sort()
      .map((f) => join(IMAGES_DIR, f))
  : [];
if (!images.length) fail(`No images: put unpackcard-giftcard-banner-1.png (up to -9) in ${IMAGES_DIR}.`);
for (const p of images) if (statSync(p).size > 10 * 1024 * 1024) fail(`${p} is over Shopee's 10MB cap.`);

// Category: must exist and be a leaf. Attributes: report what the category makes mandatory.
const cat = await apiGet("/api/v2/product/get_category", { language: "en" });
if (cat.error) fail(`get_category failed: ${cat.error} ${cat.message ?? ""}`);
const category = (cat.response?.category_list ?? []).find((c) => c.category_id === CATEGORY);
if (!category) fail(`category ${CATEGORY} is not in this shop's live category list.`);
if (category.has_children) fail(`category ${CATEGORY} "${category.original_category_name}" is not a leaf; add_item needs a leaf.`);

const tree = (await apiGet("/api/v2/product/get_attribute_tree", { category_id_list: String(CATEGORY), language: "en" })).response?.list?.[0]?.attribute_tree ?? [];
const missing = missingMandatory(tree, attrs);

const prices = faces.map((f) => facePrice(f, PRICE_PER_COIN));
const addItem = {
  category_id: CATEGORY,
  item_name: title,
  description,
  // add_item needs one price and one stock even for an item that then gets variations;
  // init_tier_variation sets each face's own price right after.
  original_price: prices[0],
  seller_stock: [{ location_id: SHOP_LOCATION_ID, stock: DEFAULT_STOCK }],
  item_status: "UNLIST",
  weight: 0.01,
  brand: { brand_id: 0, original_brand_name: "NoBrand" },
  dimension: { package_length: 1, package_width: 1, package_height: 1 },
  logistic_info: [{ logistic_id: 21003, enabled: true }], // "Virtual Goods", as every listing in this shop
  condition: "NEW",
  attribute_list: attrs,
  image: { image_id_list: images.map((_, i) => `<uploaded-image-${i + 1}>`) },
};
const tierBody = tierVariationBody("<new item_id>", faces, PRICE_PER_COIN);

console.log(`Category ${CATEGORY} "${category.original_category_name}" (leaf) ✓`);
console.log(`Images: ${images.map((p) => p.split(/[\\/]/).pop()).join(", ")}`);
console.log("\nFaces and prices:");
faces.forEach((f, i) => console.log(`  ${String(f).padStart(5)} coins  RM${prices[i].toFixed(2)}`));
console.log("\nadd_item body:\n" + JSON.stringify(addItem, null, 2));
console.log("\ninit_tier_variation body:\n" + JSON.stringify(tierBody, null, 2));
if (missing.length) {
  console.log("\nMandatory attributes this category still needs (pass --attr=<attribute_id>:<value_id>,...):");
  for (const a of missing) {
    const opts = (a.attribute_value_list ?? []).slice(0, 8).map((v) => `${v.value_id}=${v.name}`).join(", ");
    console.log(`  ${a.attribute_id} ${a.name ?? a.original_attribute_name ?? ""}${opts ? `  [${opts}]` : ""}`);
  }
}

if (!APPLY) {
  console.log("\nDRY RUN - nothing uploaded, nothing created. Re-run with --apply to make the UNLIST draft.");
  process.exit(0);
}
if (missing.length) fail("\nREFUSING --apply: fill the mandatory attributes above first.");

let itemId = arg("reuse-item");
if (itemId && !/^\d+$/.test(itemId)) fail("--reuse-item expects a numeric item_id");
if (!itemId) {
  const ids = [];
  for (const p of images) {
    const res = await apiUploadImage(p);
    const id = res?.response?.image_info_list?.[0]?.image_info?.image_id ?? res?.response?.image_info?.image_id;
    if (res.error || !id) fail(`upload_image failed for ${p}: ${res.error ?? "no image_id"} ${res.message ?? ""}\nUploaded so far (unattached): ${ids.join(", ") || "none"}`);
    ids.push(id);
    console.log(`  uploaded ${p.split(/[\\/]/).pop()} -> ${id}`);
  }
  addItem.image.image_id_list = ids;
  const created = await apiPost("/api/v2/product/add_item", addItem);
  if (created.error) fail(`add_item failed: ${created.error} ${created.message ?? ""}\nImages uploaded and unattached: ${ids.join(", ")}`);
  itemId = String(created.response?.item_id);
  console.log(`\nCreated UNLIST draft item ${itemId}.`);
}

const tier = await apiPost("/api/v2/product/init_tier_variation", tierVariationBody(Number(itemId), faces, PRICE_PER_COIN));
if (tier.error) {
  fail(
    `init_tier_variation failed: ${tier.error} ${tier.message ?? ""}\n` +
      `Draft ${itemId} exists with no variations. Fix and re-run with --reuse-item=${itemId}, ` +
      `or delete it: node --env-file=.env.local scripts/create-listing.mjs --undo=${itemId} --apply`,
  );
}
console.log(`Added ${faces.length} variation(s).`);
await mapItem(itemId, true);
console.log(`\nDraft ${itemId} is UNLIST. Check it in Seller Centre, then publish it there when you are ready.`);
