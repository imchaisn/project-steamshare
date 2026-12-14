import { NextResponse } from "next/server";
import {
  COOKIE_NAME,
  COOKIE_MAX_AGE,
  KNOWN_DEVICE_COOKIE,
  knownDeviceCookieOptions,
  signKnownDevice,
  signSession,
  verifyApiSecret,
  verifyKnownDevice,
} from "@/lib/auth";
import { getClientIp } from "@/lib/rate-limit";
import {
  clearLoginReservation,
  constantTimeEqual,
  recordLoginFailure,
  reserveLoginAttempt,
  type LoginTier,
} from "@/lib/login-throttle";

function readCookie(request: Request, name: string): string {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return "";
    }
  }
  return "";
}

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const authSecret = process.env.AUTH_SECRET;

  // Which shared failed-login bucket this caller counts against (the per-IP
  // cap applies to all): a caller holding API_SECRET has none; a browser
  // carrying the known-device marker has its own small one (login:kd), so an
  // untrusted spray cannot lock the owner out and a stolen marker gets only
  // bounded guessing; everyone else shares login:*. See lib/login-throttle.ts
  // (review 2026-12-08), which also lists the API_SECRET escape hatch:
  //   DELETE /api/admin/rate-limit?ip=login:*   (or login:kd, login:<ip>,
  //   login:<a:b:c:d>::/64 for an IPv6 /64) with header x-api-secret.
  const tier: LoginTier = verifyApiSecret(request.headers.get("x-api-secret"))
    ? "api"
    : authSecret && (await verifyKnownDevice(readCookie(request, KNOWN_DEVICE_COOKIE), authSecret))
      ? "device"
      : "untrusted";

  // Reserve this attempt's failure rows and check BEFORE comparing, so a
  // blocked caller learns nothing about the password and parallel guesses
  // count each other.
  const reservation = await reserveLoginAttempt(ip, { tier });
  if (reservation.blocked) {
    return NextResponse.json(
      { error: "Too many failed attempts. Wait 15 minutes and try again." },
      { status: 429, headers: { "Retry-After": "900" } },
    );
  }

  let password: string | undefined;
  try {
    ({ password } = (await request.json()) as { password?: string });
  } catch {
    password = undefined;
  }

  const expected = process.env.DASHBOARD_PASSWORD;
  if (
    typeof password !== "string" ||
    !password ||
    !expected ||
    !constantTimeEqual(password, expected)
  ) {
    // With a reservation the failure is already recorded (its rows stay).
    if (reservation.reservedIds.length === 0) await recordLoginFailure(ip, tier);
    return NextResponse.json({ error: "Invalid password" }, { status: 401 });
  }

  // Correct password: this attempt was not a failure.
  await clearLoginReservation(reservation.reservedIds);

  if (!authSecret) {
    return NextResponse.json(
      { error: "Server misconfigured: AUTH_SECRET not set" },
      { status: 500 },
    );
  }

  const cookieValue = await signSession(authSecret);
  const response = NextResponse.json({ success: true });
  response.cookies.set(COOKIE_NAME, cookieValue, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: COOKIE_MAX_AGE,
    path: "/",
  });
  // Marks this browser as the owner's (own login:kd bucket, see above).
  // Grants no access by itself; sent back only to /api/auth/*. proxy.ts
  // re-issues it on admin page views, and POST /api/auth/logout clears it
  // (no UI calls that route yet — see lib/auth.ts).
  response.cookies.set(
    KNOWN_DEVICE_COOKIE,
    await signKnownDevice(authSecret),
    knownDeviceCookieOptions(),
  );
  return response;
}
