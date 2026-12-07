import { NextResponse } from "next/server";
import { COOKIE_NAME } from "@/lib/auth";
import { isSameOriginRequest } from "@/lib/same-origin";

/**
 * Clear the admin session cookie. Added 2026-12-08: there was no way to end a
 * session short of waiting out the cookie. (Revoking EVERY session, including
 * a stolen copy, still means rotating AUTH_SECRET — the cookie is stateless.)
 *
 * Same-origin only (review 2026-12-08): route handlers get no built-in CSRF
 * protection, and a cross-site form POST here is a top-level navigation whose
 * Set-Cookie the browser accepts, so any page could log the owner out.
 */
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Cross-site request refused" }, { status: 403 });
  }
  const response = NextResponse.json({ success: true });
  response.cookies.set(COOKIE_NAME, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 0,
    path: "/",
  });
  return response;
}
