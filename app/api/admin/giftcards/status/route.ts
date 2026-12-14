import { NextResponse } from "next/server";
import { getGiftOrderStatus } from "@/lib/unpackcard-giftcards";

/**
 * Per-code status of ONE order, read live from UnpackCard
 * (POST /api/giftcodes/order): last 4, unused / redeemed / void, the
 * redeemer's public username and when. This is the refund evidence, and it is
 * the only place that status exists: this database keeps no code and no copy.
 *
 * Gated by proxy.ts like every /api/admin route. Read-only, so it works with
 * SHOPEE_GIFTCARDS off.
 */
const ORDER_SN = /^[A-Za-z0-9_-]{1,64}$/;

export async function GET(request: Request) {
  const order = new URL(request.url).searchParams.get("order")?.trim() ?? "";
  if (!ORDER_SN.test(order)) {
    return NextResponse.json({ error: "order is required" }, { status: 400 });
  }

  const result = await getGiftOrderStatus(order);
  if (!result.ok) {
    return NextResponse.json({ ok: false, error: result.detail, kind: result.kind }, { status: 502 });
  }
  return NextResponse.json({ ok: true, codes: result.codes });
}
