import { createAdminClient } from "@/utils/supabase/admin";
import { sendBuyerMessage } from "@/lib/shopee-chat";
import { shipOrder } from "@/lib/shopee-logistics";
import { describePaymentState, getOrderDetail } from "@/lib/shopee-api";
import { createGiftcardStore, type GiftcardDeps } from "@/lib/giftcard-orders";
import { issueGiftCodes, voidGiftCodes } from "@/lib/unpackcard-giftcards";

/**
 * The REAL dependencies for lib/giftcard-orders.ts: Supabase for the store,
 * UnpackCard's HTTP API, Shopee chat and Shopee logistics.
 *
 * Kept out of lib/giftcard-orders.ts on purpose. That module has to be
 * importable by bare `node --test` (the `@/` alias is a tsconfig path Node
 * cannot resolve), so everything that reaches the network or the database is
 * injected, and this file is the one place that wires the live ones. The
 * webhook route and the /api/admin/giftcards routes both build their deps here,
 * so they cannot drift apart. Tests never import this file; they build
 * GiftcardDeps from fakes.
 *
 * Pass the route's own client when it has one so a request opens one client.
 */
export function createGiftcardDeps(
  supabase: ReturnType<typeof createAdminClient> = createAdminClient(),
): GiftcardDeps {
  return {
    store: createGiftcardStore(supabase),
    issue: (params) => issueGiftCodes(params),
    voidCodes: (params) => voidGiftCodes(params),
    sendMessage: (params) => sendBuyerMessage(params),
    ship: (params) => shipOrder(params),
    orderState: async ({ orderSn, shopId }) => describePaymentState(await getOrderDetail(orderSn, shopId)),
    log: console,
  };
}
