import { NextResponse } from "next/server";
import { createAdminClient } from "@/utils/supabase/admin";
import {
  giftcardsEnabled,
  type GiftcardLineRow,
  type GiftcardOrderRow,
} from "@/lib/giftcard-orders";

/**
 * Admin list of gift-card orders, newest first, each with its lines.
 *
 * Gated by proxy.ts along with every other /api/admin route (the dashboard
 * cookie, or x-api-secret) — there is no per-route authorized() helper in this
 * app's admin API; the three cron routes have their own, which is a different
 * mechanism. Read-only.
 *
 * DATABASE ONLY, on purpose. Per-code status (unused / redeemed / void, who,
 * when) lives on UnpackCard and is fetched one order at a time from
 * ./status, so a slow or down UnpackCard cannot hang this list and the list
 * never makes a call that costs a rate-limit slot per row. No plain code is
 * stored here, so there is none to show: only the last 4, from UnpackCard.
 */
const LIMIT = 100;

export async function GET() {
  const supabase = createAdminClient();

  const { data: orders, error } = await supabase
    .from("giftcard_orders")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(LIMIT);

  if (error) {
    // Almost always "relation giftcard_orders does not exist": migration 0017
    // is not applied yet. Say so instead of showing a bare Postgres error.
    return NextResponse.json(
      {
        error: error.message,
        hint: "Is migration 0017_unpackcard_giftcards.sql applied?",
      },
      { status: 500 },
    );
  }

  const rows = (orders ?? []) as GiftcardOrderRow[];
  let lines: GiftcardLineRow[] = [];
  if (rows.length > 0) {
    const { data, error: lineError } = await supabase
      .from("giftcard_order_lines")
      .select("*")
      .in(
        "order_sn",
        rows.map((o) => o.order_sn),
      );
    if (lineError) {
      return NextResponse.json({ error: lineError.message }, { status: 500 });
    }
    lines = (data ?? []) as GiftcardLineRow[];
  }

  const byOrder = new Map<string, GiftcardLineRow[]>();
  for (const l of lines) {
    const list = byOrder.get(l.order_sn) ?? [];
    list.push(l);
    byOrder.set(l.order_sn, list);
  }

  return NextResponse.json({
    // Whether the webhook is selling gift cards at all, and whether this
    // deployment holds a seller key. Neither is the key itself.
    enabled: giftcardsEnabled(),
    keyConfigured: Boolean(process.env.UNPACKCARD_GIFT_SELLER_KEY),
    orders: rows.map((o) => ({
      ...o,
      lines: (byOrder.get(o.order_sn) ?? []).sort((a, b) => a.line.localeCompare(b.line)),
    })),
  });
}
