import { NextResponse } from "next/server";
import { COOKIE_NAME, KNOWN_DEVICE_COOKIE, knownDeviceCookieOptions } from "@/lib/auth";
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
  // Also drop the known-device marker (review 2026-12-08): logging out on a
  // borrowed or shared PC must not leave it behind. Same path it was set on,
  // or the browser keeps it. NOTE: nothing in the UI calls this route yet
  // (/admin has no Log out control), so until one ships it runs only when
  // someone sends this same-origin POST by hand (devtools fetch).
  response.cookies.set(KNOWN_DEVICE_COOKIE, "", knownDeviceCookieOptions(0));
  return response;
}
