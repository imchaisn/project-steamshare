import { NextResponse } from "next/server";
import { exchangeCodeForToken, saveShopToken } from "@/lib/shopee-auth";
import { parseAuthRedirect } from "@/lib/shopee-shops";

/**
 * OAuth-style redirect target Shopee sends the browser to after a seller
 * completes shop authorization: `?code=...&shop_id=...`. Public route — no
 * session cookie exists on this request, Shopee is redirecting the seller's
 * own browser here directly. See proxy.ts PUBLIC_PREFIXES.
 *
 * This domain (or its Test Redirect URL Domain equivalent in sandbox) must
 * match what's configured in the Console's App settings, or Shopee will
 * reject redirect_uri per spec §1.2.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const redirect = parseAuthRedirect(searchParams);

  if (redirect.kind === "error") {
    return htmlResponse(
      "Authorization failed",
      `${redirect.message} Shopee's own error, if any, would normally appear as extra query params — check the URL this page was reached at.`,
      400,
    );
  }

  try {
    // Shop-account login names one shop. Main-account login (2026-12-13)
    // can cover several shops; Shopee returns one token pair for all of
    // them and each shop refreshes it on its own from then on.
    const { accessToken, refreshToken, expireIn, shopIds } = await exchangeCodeForToken(
      redirect.code,
      redirect.kind === "shop" ? redirect.shopId : { mainAccountId: redirect.mainAccountId },
    );
    if (shopIds.length === 0) {
      return htmlResponse(
        "No shop in this authorization",
        "Shopee returned no shop for this main account. Open the authorization link again and tick the shop to connect.",
        400,
      );
    }
    for (const shopId of shopIds) {
      await saveShopToken(shopId, accessToken, refreshToken, expireIn);
    }
    return htmlResponse(
      "Shopee shop authorized",
      `shop_id ${shopIds.join(", ")} ${shopIds.length === 1 ? "is" : "are"} now connected. Access token stored, expires in ${Math.round(expireIn / 60)} minutes — it will auto-refresh on future API calls.`,
      200,
    );
  } catch (err) {
    return htmlResponse(
      "Token exchange failed",
      err instanceof Error ? err.message : "Unknown error",
      500,
    );
  }
}

function htmlResponse(title: string, message: string, status: number) {
  return new NextResponse(
    `<!doctype html><html><body style="font-family:system-ui;padding:2rem;max-width:40rem;margin:0 auto">
      <h1>${title}</h1><p>${message}</p>
    </body></html>`,
    { status, headers: { "Content-Type": "text/html" } },
  );
}
