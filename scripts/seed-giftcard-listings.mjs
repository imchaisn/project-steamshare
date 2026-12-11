/**
 * seed-giftcard-listings.mjs
 * Sync the Shopee listing -> UnpackCard gift-card face mapping (table
 * `giftcard_listings`, migration 0017) into Supabase from a LOCAL file.
 *
 * This is the table the webhook reads to answer "the buyer bought item_id X /
 * model_id Y - is that an UnpackCard gift card, and which coin face?". A Shopee
 * order names the item, never what we mean by it, and item names are marketing
 * copy that gets edited, so nothing but this explicit mapping can tell. An item
 * that is NOT in this table is treated as a game (and, with no game mapping
 * either, filed as no_mapping), so a gift-card listing that is missing here is
 * a paid order nobody serves.
 *
 * Idempotent: keyed on (item_id, model_id), so re-running re-points an existing
 * mapping instead of duplicating it. Safe to run after every listing change.
 *
 * This repo is PUBLIC. This script contains no credentials and no item ids by
 * design - the listings file lives outside the repo and is never committed.
 * Keep it next to shopee-listings.json in the same local vault folder.
 *
 * Usage:
 *   DB_PASSWORD=xxx \
 *   GIFTCARD_LISTINGS_FILE="C:/Users/ASUS/Desktop/SteamShare/vault/giftcard-listings.json" \
 *   node scripts/seed-giftcard-listings.mjs [--dry-run]
 *
 * giftcard-listings.json shape - copy this, fill in your real values:
 *
 *   {
 *     "listings": [
 *       {
 *         "itemId":  "12345678901",   // Shopee item_id. A string is safer: ids
 *                                     // can exceed JavaScript's safe integer range.
 *         "modelId": "0",             // Shopee model_id (variation). OPTIONAL;
 *                                     // omit or 0 for a listing with no variations.
 *                                     // One listing with a variation per face
 *                                     // (10 / 25 / 50 ...) takes one row per model.
 *         "coins":   100,             // 10, 25, 50, 100, 250, 500, 1000 or 2000
 *         "note":    "100 coins"      // OPTIONAL, for your own eyes only
 *       }
 *     ]
 *   }
 *
 * An item that already maps to a GAME in shopee_listings is refused: one
 * listing must be one product, or the same order would be both delivered a
 * Steam account and issued a code.
 */

import { readFileSync, existsSync } from "fs";
import { resolve } from "path";

const DRY = process.argv.includes("--dry-run");
const PROJECT_REF = "vwefthulbxqarttytvpl";
const DB_HOST = "aws-0-ap-northeast-1.pooler.supabase.com";
const DB_PASSWORD = process.env.DB_PASSWORD ?? process.env.SUPABASE_DB_PASSWORD ?? "";
const LISTINGS_FILE = process.env.GIFTCARD_LISTINGS_FILE ?? "";

// UnpackCard's GIFT_CARD_VALUES. Kept in step with the check constraints in
// supabase/migrations/0017_unpackcard_giftcards.sql and GIFT_COIN_FACES in
// lib/unpackcard-giftcards.ts; lib/unpackcard-giftcards.test.ts fails if they
// disagree. UnpackCard answers 400 for any other face.
const FACES = [10, 25, 50, 100, 250, 500, 1000, 2000];

const missing = [];
if (!DB_PASSWORD) missing.push("DB_PASSWORD");
if (!LISTINGS_FILE) missing.push("GIFTCARD_LISTINGS_FILE");
if (missing.length) {
  console.error(`\nMissing env var(s): ${missing.join(", ")}\n`);
  if (missing.includes("GIFTCARD_LISTINGS_FILE")) {
    console.error(
      "GIFTCARD_LISTINGS_FILE must point at your local listings JSON - see the\n" +
        "commented example at the top of this file for the exact shape.\n" +
        "Keep it OUTSIDE this repo (this repo is public); the same vault folder\n" +
        "as shopee-listings.json is the right place.\n",
    );
  }
  process.exit(1);
}

const listingsPath = resolve(LISTINGS_FILE);
if (!existsSync(listingsPath)) {
  console.error(
    `\nListings file not found: ${listingsPath}\n\n` +
      "Create it, or point GIFTCARD_LISTINGS_FILE somewhere else. Expected shape:\n\n" +
      '  { "listings": [ { "itemId": "12345678901", "modelId": "0", "coins": 100, "note": "100 coins" } ] }\n\n' +
      "itemId comes from the Shopee Seller Centre listing URL / v2.product.get_item_list.\n" +
      "modelId is the variation id and may be omitted for listings with no variations.\n" +
      `coins must be one of ${FACES.join(", ")}.\n`,
  );
  process.exit(1);
}

// This repo is public and .gitignore does not cover a listings file anywhere
// inside it. Warn loudly if the path resolves inside the working tree.
if (listingsPath.startsWith(resolve(process.cwd()))) {
  console.warn(
    `\nWARNING: ${listingsPath} is inside the repo working tree.\n` +
      "This repo is PUBLIC. Move the file outside the repo, or confirm .gitignore\n" +
      "covers it, before you commit anything.\n",
  );
}

// -- Parse + validate before touching the database ---------------------------
// Everything is validated up front so a bad file is rejected wholesale rather
// than half-applied, and the error names every problem at once.
let parsed;
try {
  parsed = JSON.parse(readFileSync(listingsPath, "utf8"));
} catch (e) {
  console.error(`\n${listingsPath} is not valid JSON: ${e.message}\n`);
  process.exit(1);
}

const listings = parsed?.listings;
if (!Array.isArray(listings) || listings.length === 0) {
  console.error(`\n${listingsPath} must contain a non-empty "listings" array.\n`);
  process.exit(1);
}

/**
 * Shopee ids are bigints. JSON.parse turns a bare number into a float64, which
 * silently loses precision past 2^53, so: accept a digits-only string
 * (preferred) or a safe integer, reject anything else, and hand pg a string so
 * the value reaches Postgres byte-for-byte. Same rule as seed-shopee-listings.mjs.
 */
function normalizeId(value, field, index) {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(
        `listings[${index}].${field} = ${value} is not an exact non-negative integer. ` +
          "Quote it as a JSON string to avoid float64 precision loss.",
      );
    }
    return String(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return value.trim();
  throw new Error(`listings[${index}].${field} must be a digits-only string or integer, got ${JSON.stringify(value)}`);
}

const rows = [];
const problems = [];
for (const [i, l] of listings.entries()) {
  try {
    const itemId = normalizeId(l?.itemId, "itemId", i);
    if (itemId === null) throw new Error(`listings[${i}].itemId is required`);
    // Absent modelId means "listing has no variations" - 0, as in 0007.
    const modelId = normalizeId(l?.modelId, "modelId", i) ?? "0";
    const coins = typeof l?.coins === "number" ? l.coins : Number(l?.coins);
    if (!FACES.includes(coins)) {
      throw new Error(`listings[${i}].coins must be one of ${FACES.join(", ")}, got ${JSON.stringify(l?.coins)}`);
    }
    rows.push({ itemId, modelId, coins, note: l?.note ?? "" });
  } catch (e) {
    problems.push(e.message);
  }
}

// Duplicate (item_id, model_id) inside the file: the DB upsert would let the
// last one win, which is a silent wrong-face bug. Reject it.
const seen = new Map();
for (const r of rows) {
  const key = `${r.itemId}/${r.modelId}`;
  if (seen.has(key)) problems.push(`duplicate (itemId, modelId) in file: ${key}`);
  seen.set(key, true);
}

if (problems.length) {
  console.error(`\n${listingsPath} has ${problems.length} problem(s):\n`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error("");
  process.exit(1);
}

// -- Apply -------------------------------------------------------------------
const { default: pg } = await import("pg");
const client = new pg.Client({
  host: DB_HOST, port: 5432, database: "postgres",
  user: `postgres.${PROJECT_REF}`, password: DB_PASSWORD,
  ssl: { rejectUnauthorized: false },
});
await client.connect();

const summary = [];
try {
  await client.query("begin");

  for (const r of rows) {
    // One listing must be one product. A (item, model) that is already a game
    // would be split by the webhook as a gift card and never reach the game
    // path, so refuse rather than silently take it over.
    const { rows: asGame } = await client.query(
      `select 1 from shopee_listings where item_id = $1 and model_id in ($2, 0) limit 1`,
      [r.itemId, r.modelId],
    );
    if (asGame.length) {
      throw new Error(
        `item ${r.itemId}/${r.modelId} is already mapped to a GAME in shopee_listings. ` +
          "Remove that mapping first, or fix the item id in the listings file.",
      );
    }

    // xmax = 0 is Postgres' documented way to tell an INSERT apart from an
    // ON CONFLICT UPDATE in the same RETURNING clause.
    const { rows: out } = await client.query(
      `insert into giftcard_listings (item_id, model_id, coins)
       values ($1,$2,$3)
       on conflict (item_id, model_id) do update set coins = excluded.coins
       returning (xmax = 0) as inserted`,
      [r.itemId, r.modelId, r.coins],
    );

    summary.push({
      listing: `${r.itemId}/${r.modelId}`,
      coins: r.coins,
      result: out[0].inserted ? "inserted" : "updated",
      note: r.note,
    });
  }

  if (DRY) { await client.query("rollback"); console.log("\nDRY RUN - rolled back\n"); }
  else { await client.query("commit"); console.log("\nCommitted.\n"); }
} catch (e) {
  await client.query("rollback");
  console.error("Rolled back:", e.message);
  process.exitCode = 1;
} finally {
  console.table(summary);
  await client.end();
}
