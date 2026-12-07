import { type NextRequest, NextResponse } from "next/server";
import {
  COOKIE_NAME,
  KNOWN_DEVICE_COOKIE,
  knownDeviceCookieOptions,
  shouldRefreshKnownDevice,
  signKnownDevice,
  verifySession,
  verifyApiSecret,
} from "@/lib/auth";

/** Paths that never require authentication. */
const PUBLIC_PREFIXES = [
  "/",
  "/api/lookup",
  "/admin/login",
  "/api/auth/",
  "/terms",
  "/tutorial",
  "/games", // public shop-front catalogue; read-only, no buyer data
  "/api/shopee/callback", // Shopee redirects the seller's own browser here, no session cookie exists
  "/api/webhooks/shopee", // Shopee calls this server-to-server; auth is its own request signature, not ours
  "/api/cron/", // Vercel's cron invoker sends `Authorization: Bearer $CRON_SECRET` and no cookie; the route checks it and fails closed
  "/api/health", // external uptime monitors hit this with no auth of any kind
];

function isPublic(pathname: string): boolean {
  if (pathname === "/") return true;
  if (pathname.startsWith("/_next")) return true;
  return PUBLIC_PREFIXES.some((p) => p !== "/" && pathname.startsWith(p));
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (isPublic(pathname)) return NextResponse.next();

  if (verifyApiSecret(request.headers.get("x-api-secret"))) {
    return NextResponse.next();
  }

  const cookieValue = request.cookies.get(COOKIE_NAME)?.value ?? "";
  const authSecret = process.env.AUTH_SECRET ?? "";

  if (cookieValue && authSecret) {
    const valid = await verifySession(cookieValue, authSecret);
    if (valid) {
      const response = NextResponse.next();
      // (Re)issue the known-device marker on admin page views (review
      // 2026-12-08): an owner whose session predates the marker gets one
      // without logging in, and an owner who uses /admin keeps a fresh one,
      // so his next login after the session expires is never stuck behind a
      // sprayed global cap. The marker is path-scoped to /api/auth, so it
      // cannot be read here; re-issuing is a cheap HMAC. See lib/auth.ts.
      if (shouldRefreshKnownDevice(request.method, pathname)) {
        response.cookies.set(
          KNOWN_DEVICE_COOKIE,
          await signKnownDevice(authSecret),
          knownDeviceCookieOptions(),
        );
      }
      return response;
    }
  }

  const loginUrl = new URL("/admin/login", request.url);
  loginUrl.searchParams.set("next", pathname);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
