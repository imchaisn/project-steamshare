import { NextResponse } from "next/server";
import {
  COOKIE_NAME,
  COOKIE_MAX_AGE,
  KNOWN_DEVICE_COOKIE,
  KNOWN_DEVICE_COOKIE_PATH,
  KNOWN_DEVICE_MAX_AGE,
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

  // Exempt from the GLOBAL failed-login cap only (the per-IP cap still
  // applies): a caller holding API_SECRET, or a browser that has logged in
  // successfully before. See lib/login-throttle.ts (review 2026-12-08).
  const trusted =
    verifyApiSecret(request.headers.get("x-api-secret")) ||
    (authSecret
      ? await verifyKnownDevice(readCookie(request, KNOWN_DEVICE_COOKIE), authSecret)
      : false);

  // Reserve this attempt's failure rows and check BEFORE comparing, so a
  // blocked caller learns nothing about the password and parallel guesses
  // count each other.
  const reservation = await reserveLoginAttempt(ip, { trusted });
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
    if (reservation.reservedIds.length === 0) await recordLoginFailure(ip);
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
  // Marks this browser as the owner's for the global-cap exemption. Grants no
  // access by itself; sent back only to /api/auth/*.
  response.cookies.set(KNOWN_DEVICE_COOKIE, await signKnownDevice(authSecret), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: KNOWN_DEVICE_MAX_AGE,
    path: KNOWN_DEVICE_COOKIE_PATH,
  });
  return response;
}
