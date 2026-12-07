import { NextResponse } from "next/server";
import { COOKIE_NAME } from "@/lib/auth";

/**
 * Clear the admin session cookie. Added 2026-12-08: there was no way to end a
 * session short of waiting out the cookie. (Revoking EVERY session, including
 * a stolen copy, still means rotating AUTH_SECRET — the cookie is stateless.)
 */
export async function POST() {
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
