import { NextResponse } from "next/server";
import { COOKIE_NAME, COOKIE_MAX_AGE, signSession } from "@/lib/auth";
import { getClientIp } from "@/lib/rate-limit";
import {
  constantTimeEqual,
  isLoginThrottled,
  recordLoginFailure,
} from "@/lib/login-throttle";

export async function POST(request: Request) {
  const ip = getClientIp(request);

  // Throttle BEFORE comparing, so a blocked caller learns nothing about the
  // password. See lib/login-throttle.ts (finding 2026-12-08).
  if (await isLoginThrottled(ip)) {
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
    await recordLoginFailure(ip);
    return NextResponse.json({ error: "Invalid password" }, { status: 401 });
  }

  const authSecret = process.env.AUTH_SECRET;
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
  return response;
}
