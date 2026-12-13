import { NextResponse } from "next/server";
import { verifyApiSecret } from "@/lib/auth";
import { refreshQuietShopTokens } from "@/lib/shopee-auth";

/**
 * Daily keep-alive for every authorized Shopee shop's token (2026-12-13).
 *
 * Steamshare's own shop refreshes itself all day through API traffic. A
 * second shop (UnpackCard gift codes) can go days without a call, and a
 * Shopee refresh token dies after 30 unused days, after which only the shop
 * owner can bring it back by authorizing again. This route refreshes any
 * shop whose refresh token has under 20 days left (lib/shopee-shops.ts).
 *
 * Auth is the same fail-closed pattern as /api/cron/follow-up: `/api/cron/`
 * is public in proxy.ts, so this route checks `Authorization: Bearer
 * $CRON_SECRET` (what Vercel's cron sends) or the manual x-api-secret.
 */
export const maxDuration = 60;

function authorized(request: Request): { ok: true } | { ok: false; status: number; error: string } {
  if (verifyApiSecret(request.headers.get("x-api-secret"))) return { ok: true };
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return { ok: false, status: 503, error: "CRON_SECRET is not set, so this cron refuses to run." };
  }
  if (request.headers.get("authorization") === `Bearer ${cronSecret}`) return { ok: true };
  return { ok: false, status: 401, error: "Unauthorized." };
}

export async function GET(request: Request) {
  const auth = authorized(request);
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status });

  try {
    const result = await refreshQuietShopTokens();
    console.info(
      `[cron/shopee-tokens] shops=${result.shops} refreshed=${result.refreshed.join(",") || "-"} ` +
        `failed=${result.failed.length} expired=${result.expired.join(",") || "-"}`,
    );
    for (const f of result.failed) console.error(`[cron/shopee-tokens] shop ${f.shopId}: ${f.error}`);
    // 200 even with failures: the body carries them, and a retry storm on a
    // single-use refresh token would only make things worse.
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[cron/shopee-tokens] sweep threw: ${detail}`);
    return NextResponse.json({ ok: false, error: detail }, { status: 500 });
  }
}
