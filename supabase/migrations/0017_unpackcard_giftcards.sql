-- ============================================================
-- 0017_unpackcard_giftcards.sql
-- Project Steamshare — sell UnpackCard gift codes through our Shopee shop
-- Run via: Supabase dashboard → SQL editor, or
--          DB_PASSWORD=... node scripts/run-migrations.mjs 0017
-- ============================================================
--
-- INDEPENDENT of every earlier migration: three new tables, nothing that
-- exists is touched. Safe to apply before the code that reads them ships, and
-- the webhook ignores them entirely until SHOPEE_GIFTCARDS=true.
--
-- ── WHAT THIS IS ──────────────────────────────────────────────────────────
-- A buyer pays on Shopee for an "UnpackCard gift card" listing. The webhook
-- asks UnpackCard's server (POST /api/giftcodes/issue, authenticated with the
-- seller key held in UNPACKCARD_GIFT_SELLER_KEY) for one one-use code per
-- unit, then sends them all in ONE Shopee chat message. Codes are DERIVED on
-- UnpackCard's side from (seller, order, line, unit), so asking again for the
-- same order and line returns the same codes. That is what lets this side
-- stay stateless about the codes themselves.
--
-- ── WHAT IS DELIBERATELY NOT STORED: THE CODES ────────────────────────────
-- No plain code is ever written to this database, not in a column, not in an
-- error string, not in a log. A code is money until it is redeemed, and this
-- database's admin panel is already the weakest link (CHECKPOINT.md open item
-- 0b). The admin "Gift cards" view gets its per-code status (last 4 chars,
-- unused / redeemed / void, who redeemed it and when) from UnpackCard's own
-- order endpoint at read time, never from a copy kept here.
--
-- ── WHY NOT REUSE `orders` / `order_games` ────────────────────────────────
-- Those tables describe a Steam account allocated to a buyer, and every
-- reader of them (the buyer lookup, the 72 h follow-up, the chat sweep, the
-- admin Orders tab) assumes that. A gift-card order has no account and no
-- game; a row in `orders` would show up in all of those as a broken order.
-- Keeping gift cards in their own three tables means nothing that exists can
-- misread one. The webhook sends a mixed order's game items down the old path
-- and its gift-card items down this one.

-- ── giftcard_listings ─────────────────────────────────────────
-- Operator-maintained: which Shopee listing (item + variation) is which coin
-- face. Same shape and same reasoning as shopee_listings in 0007 (model_id is
-- part of the key, 0 means "no variations", never null), but a separate table
-- so a gift-card listing can never be mistaken for a game and fall into the
-- game path's no_mapping. Seeded by scripts/seed-giftcard-listings.mjs.
--
-- The check list is UnpackCard's GIFT_CARD_VALUES. UnpackCard answers 400 for
-- any other face, so a typo here is stopped at seed time instead of after a
-- buyer has paid.
create table if not exists giftcard_listings (
  item_id    bigint      not null,
  model_id   bigint      not null default 0,
  coins      int         not null check (coins in (10, 25, 50, 100, 250, 500, 1000, 2000)),
  created_at timestamptz not null default now(),
  primary key (item_id, model_id)
);

-- ── giftcard_orders ───────────────────────────────────────────
-- One row per Shopee order that carries at least one gift-card item. The
-- latches mirror the game path exactly (see the CLAIM -> SEND -> KEEP-OR-
-- RELEASE protocol in app/api/webhooks/shopee/route.ts):
--
--   delivered_at   claimed with `... where order_sn = $1 and delivered_at is
--                  null` before the chat send. Of two concurrent pushes
--                  exactly one gets a row back. Kept on success AND on an
--                  ambiguous failure; released only on a proven one.
--   shipped_at     same protocol for v2.logistics.ship_order.
--   voided_at      same protocol for the void call made when Shopee reports
--                  the order CANCELLED. Voiding is idempotent on UnpackCard,
--                  so unlike the other two a failed void releases its latch
--                  whatever the failure was (see voidOnce in
--                  lib/giftcard-orders.ts).
--
-- *_attempts are approximate under concurrency (read-then-write) and are
-- diagnostics, not latches. *_error holds redacted text from our own clients
-- and never a code.
--
-- buyer_user_id / shop_id are kept so an admin Resend, which has no Shopee
-- push to read them from, can still address the chat message.
create table if not exists giftcard_orders (
  order_sn          text        primary key,
  buyer_user_id     bigint,
  shop_id           bigint,
  delivered_at      timestamptz,
  delivery_attempts int         not null default 0,
  delivery_error    text,
  shipped_at        timestamptz,
  ship_attempts     int         not null default 0,
  ship_error        text,
  voided_at         timestamptz,
  created_at        timestamptz not null default now()
);

-- The reconciliation / admin query: orders still waiting for their message.
-- Partial, so it stays tiny however many orders are delivered.
create index if not exists giftcard_orders_undelivered_idx
  on giftcard_orders (created_at)
  where delivered_at is null;

-- ── giftcard_order_lines ──────────────────────────────────────
-- One row per (order, line) where line is `${itemId}:${modelId}` — the exact
-- string sent to UnpackCard as `line`, which is half of what its derivation
-- and its 409 conflict check key on. coins and quantity are recorded here so a
-- retry or an admin Resend asks UnpackCard for exactly what the first call
-- did: a different coins or quantity for a known (order, line) is a 409.
--
-- codes_issued_at means "UnpackCard answered 200 for this line at least once".
-- issue_error is the last failure for the line, cleared on success.
create table if not exists giftcard_order_lines (
  order_sn        text        not null references giftcard_orders(order_sn) on delete cascade,
  line            text        not null,
  item_id         bigint      not null,
  model_id        bigint      not null default 0,
  coins           int         not null check (coins in (10, 25, 50, 100, 250, 500, 1000, 2000)),
  -- 1-20 is UnpackCard's own bound for one issue call.
  quantity        int         not null default 1 check (quantity between 1 and 20),
  codes_issued_at timestamptz,
  issue_error     text,
  primary key (order_sn, line)
);

-- ── Row Level Security ────────────────────────────────────────
-- Same deny-all convention as every table since 0001_init.sql: authenticated
-- and anon get nothing, service_role bypasses RLS entirely, so every read and
-- write goes through createAdminClient(). None of these tables is
-- buyer-facing.
alter table giftcard_listings    enable row level security;
alter table giftcard_orders      enable row level security;
alter table giftcard_order_lines enable row level security;

-- `create policy` has no IF NOT EXISTS, so drop-then-create keeps this file
-- safe to re-run after a partial application.
drop policy if exists "deny_all"      on giftcard_listings;
drop policy if exists "deny_all_anon" on giftcard_listings;
create policy "deny_all"      on giftcard_listings as restrictive for all to authenticated using (false);
create policy "deny_all_anon" on giftcard_listings as restrictive for all to anon          using (false);

drop policy if exists "deny_all"      on giftcard_orders;
drop policy if exists "deny_all_anon" on giftcard_orders;
create policy "deny_all"      on giftcard_orders as restrictive for all to authenticated using (false);
create policy "deny_all_anon" on giftcard_orders as restrictive for all to anon          using (false);

drop policy if exists "deny_all"      on giftcard_order_lines;
drop policy if exists "deny_all_anon" on giftcard_order_lines;
create policy "deny_all"      on giftcard_order_lines as restrictive for all to authenticated using (false);
create policy "deny_all_anon" on giftcard_order_lines as restrictive for all to anon          using (false);
