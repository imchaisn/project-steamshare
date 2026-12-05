import { NextResponse } from "next/server";
import { verifyApiSecret } from "@/lib/auth";
import { runBoost } from "@/lib/shopee-boost";

/**
 * Bumps up to 5 Shopee listings (lib/shopee-boost.ts). Called by the
 * "Shopee bump" GitHub workflow; `?dryRun=1` reports the picks without
 * bumping. Same auth gate as /api/cron/chat-sweep.
 */
export const maxDuration = 60;

function authorized(request: Request): "ok" | "unset" | "denied" {
  const apiSecret = process.env.API_SECRET;
  const cronSecret = process.env.CRON_SECRET;
  if (!apiSecret && !cronSecret) return "unset";
  if (verifyApiSecret(request.headers.get("x-api-secret"))) return "ok";
  const auth = request.headers.get("authorization") ?? "";
  if (cronSecret && auth === `Bearer ${cronSecret}`) return "ok";
  return "denied";
}

export async function GET(request: Request) {
  const gate = authorized(request);
  if (gate === "unset") {
    return NextResponse.json(
      { ok: false, error: "Neither API_SECRET nor CRON_SECRET is set; refusing to run." },
      { status: 503 },
    );
  }
  if (gate === "denied") return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });

  const dryRun = new URL(request.url).searchParams.get("dryRun") === "1";
  try {
    const summary = await runBoost({ dryRun });
    if (!summary.ok) console.error(`[boost] ${summary.note}`);
    return NextResponse.json(summary);
  } catch (e) {
    console.error(`[boost] unexpected throw: ${String(e)}`);
    return NextResponse.json({ ok: false, error: String(e) }, { status: 200 });
  }
}
