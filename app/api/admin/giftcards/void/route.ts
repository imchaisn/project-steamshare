import { NextResponse } from "next/server";
import { createGiftcardDeps } from "@/lib/giftcard-deps";

/**
 * Admin "Void unused codes": the step BEFORE refunding a gift-card order.
 *
 * Voids every code of the order that nobody has used yet, and returns the ones
 * somebody already redeemed (last 4, who, when). Those cannot be taken back:
 * that list is the evidence for refusing a refund on them, and for Shopee if
 * the buyer opens a dispute.
 *
 * Idempotent on UnpackCard's side, so pressing it again just reports the same
 * answer. Not behind SHOPEE_GIFTCARDS: voiding only ever removes the ability
 * to spend a code, which is the safe direction in any incident. Marks
 * giftcard_orders.voided_at so Resend then refuses to send dead codes.
 *
 * Gated by proxy.ts like every /api/admin route.
 */
const ORDER_SN = /^[A-Za-z0-9_-]{1,64}$/;

export async function POST(request: Request) {
  let body: { orderSn?: string } = {};
  try {
    body = (await request.json()) as { orderSn?: string };
  } catch {
    body = {};
  }
  const orderSn = body.orderSn?.trim() ?? "";
  if (!ORDER_SN.test(orderSn)) {
    return NextResponse.json({ error: "orderSn is required" }, { status: 400 });
  }

  const deps = createGiftcardDeps();

  let known;
  try {
    known = await deps.store.readOrder(orderSn);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
  if (!known) {
    return NextResponse.json({ error: "No gift-card order with that order number." }, { status: 404 });
  }

  const result = await deps.voidCodes({ order: orderSn, reason: "admin_void" });
  if (!result.ok) {
    return NextResponse.json(
      { error: `UnpackCard did not void the codes: ${result.detail}`, kind: result.kind },
      { status: 502 },
    );
  }

  try {
    await deps.store.markVoided(orderSn);
  } catch (err) {
    // The codes ARE voided; only our own stamp failed. Say so rather than fail.
    console.error(
      `[giftcard] ordersn=${orderSn} voided on UnpackCard but voided_at could not be stamped: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  console.info(
    `[giftcard] ordersn=${orderSn} admin void: ${result.voided} unused code(s) voided, ` +
      `${result.redeemed.length} already redeemed.`,
  );
  return NextResponse.json({ ok: true, voided: result.voided, redeemed: result.redeemed });
}
