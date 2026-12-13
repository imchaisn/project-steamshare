// node --test scripts/giftcard-listing.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  GIFT_COIN_FACES,
  candidateCategories,
  faceFromModel,
  facePrice,
  mappingRows,
  missingMandatory,
  parseAttrs,
  parseFaces,
  tierVariationBody,
} from "./giftcard-listing-lib.mjs";

test("faces match lib/unpackcard-giftcards.ts and migration 0017", () => {
  const ts = readFileSync(join(import.meta.dirname, "..", "lib", "unpackcard-giftcards.ts"), "utf8");
  const m = /GIFT_COIN_FACES = \[([^\]]+)\]/.exec(ts);
  assert.deepEqual(m[1].split(",").map((s) => Number(s.trim())), GIFT_COIN_FACES);
  const sql = readFileSync(join(import.meta.dirname, "..", "supabase", "migrations", "0017_unpackcard_giftcards.sql"), "utf8");
  assert.match(sql, new RegExp(`coins in \\(${GIFT_COIN_FACES.join(", ")}\\)`));
});

test("faceFromModel: SKU wins, then exactly one '<n> coins'", () => {
  assert.equal(faceFromModel({ model_sku: "UPC-GC-250", model_name: "whatever 10 coins" }), 250);
  assert.equal(faceFromModel({ model_sku: "UPC-GC-99" }), null);
  assert.equal(faceFromModel({ model_name: "100 Coins" }), 100);
  assert.equal(faceFromModel({ model_name: "1,000 Coins" }), 1000);
  assert.equal(faceFromModel({ model_name: "RM10 - 10 coins" }), 10);
  assert.equal(faceFromModel({ model_name: "50 syiling" }), 50);
  assert.equal(faceFromModel({ model_name: "100" }), null);
  assert.equal(faceFromModel({ model_name: "10 coins + 25 coins" }), null);
  assert.equal(faceFromModel({ model_name: "30 Coins" }), null);
  assert.equal(faceFromModel({}), null);
});

test("parseFaces", () => {
  assert.deepEqual(parseFaces(undefined), GIFT_COIN_FACES);
  assert.deepEqual(parseFaces("100,10"), [10, 100]);
  assert.throws(() => parseFaces("10,15"));
  assert.throws(() => parseFaces("10,10"));
});

test("facePrice rounds to the sen and refuses silly rates", () => {
  assert.equal(facePrice(10, 1), 10);
  assert.equal(facePrice(25, 1.1), 27.5);
  assert.equal(facePrice(10, 1.0333), 10.33);
  assert.throws(() => facePrice(10, 0));
  assert.throws(() => facePrice(10, Number.NaN));
  assert.throws(() => facePrice(10, 6));
});

test("parseAttrs and missingMandatory", () => {
  const attrs = parseAttrs("100370:5576, 101198:7058");
  assert.deepEqual(attrs[0], { attribute_id: 100370, attribute_value_list: [{ value_id: 5576 }] });
  assert.throws(() => parseAttrs("100370"));
  const tree = [
    { attribute_id: 100370, mandatory: true },
    { attribute_id: 1, mandatory: true },
    { attribute_id: 2, mandatory: false },
  ];
  assert.deepEqual(missingMandatory(tree, attrs).map((a) => a.attribute_id), [1]);
});

test("candidateCategories keeps matching leaves only", () => {
  const list = [
    { category_id: 1, original_category_name: "Vouchers", has_children: true },
    { category_id: 2, original_category_name: "Game Credits & Vouchers", has_children: false },
    { category_id: 3, original_category_name: "PC Game", has_children: false },
    { category_id: 4, original_category_name: "E-Wallet Top Up", has_children: false },
  ];
  assert.deepEqual(candidateCategories(list).map((c) => c.id), [2, 4]);
});

test("tierVariationBody: one tier, one model per face with SKU, price and stock", () => {
  const b = tierVariationBody(42, [10, 100], 1.1);
  assert.equal(b.item_id, 42);
  assert.deepEqual(b.tier_variation[0].option_list, [{ option: "10 Coins" }, { option: "100 Coins" }]);
  assert.deepEqual(b.model[1], {
    tier_index: [1],
    original_price: 110,
    model_sku: "UPC-GC-100",
    seller_stock: [{ location_id: "MYZ", stock: 99999 }],
  });
});

test("mappingRows refuses unclear or duplicate faces, maps the rest", () => {
  const ok = mappingRows(7, [
    { model_id: 11, model_name: "10 Coins", model_sku: "UPC-GC-10" },
    { model_id: 12, model_name: "100 Coins" },
  ]);
  assert.deepEqual(ok.rows, [
    { item_id: "7", model_id: "11", coins: 10 },
    { item_id: "7", model_id: "12", coins: 100 },
  ]);
  assert.equal(mappingRows(7, [{ model_id: 1, model_name: "Small" }]).rows, null);
  assert.equal(mappingRows(7, [{ model_id: 1, model_name: "10 Coins" }, { model_id: 2, model_sku: "UPC-GC-10" }]).rows, null);
  assert.deepEqual(mappingRows(7, [], "UnpackCard Gift Card 50 Coins").rows, [{ item_id: "7", model_id: "0", coins: 50 }]);
  assert.equal(mappingRows(7, [], "UnpackCard Gift Card").rows, null);
});
