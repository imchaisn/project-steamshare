import { NextResponse } from "next/server";
import { createGiftcardDeps } from "@/lib/giftcard-deps";
import { giftcardsEnabled, resendGiftcardOrder } from "@/lib/giftcard-orders";

/**
 * Admin "Resend": deliver a gift-card order whose chat message never went out.
 *
 * Allowed only while giftcard_orders.delivered_at is null, enforced by the
 * same database latch the webhook uses (see resendGiftcardOrder), so pressing
 * it twice, or while a push is mid-send, cannot put two messages in a buyer's
 * chat. Re-issuing returns the SAME codes; no second set is ever created.
 *
 * Needs SHOPEE_GIFTCARDS=true like the webhook: issuing codes and messaging a
 * buyer are exactly what that switch turns off, and an incident that turned it
 * off should not be undone by a button. Voiding does not need it.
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

  if (!giftcardsEnabled()) {
    return NextResponse.json(
      {
        error:
          "Gift cards are switched off on this deployment (SHOPEE_GIFTCARDS is not true), so Resend is " +
          "disabled. Turn the switch on and redeploy first.",
      },
      { status: 409 },
    );
  }

  const result = await resendGiftcardOrder(createGiftcardDeps(), { orderSn });
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json({ ok: true, message: result.message });
}
