/**
 * Same-origin check for state-changing route handlers that a browser could be
 * tricked into calling cross-site (review 2026-12-08, logout CSRF).
 *
 * Browsers send Sec-Fetch-Site on every request and Origin on every POST, so
 * a cross-site form or fetch is always refused. A request with neither
 * header (curl, a server-side script) is not a browser CSRF vector and is
 * allowed. No imports: loadable on bare `node --test`.
 */
export function isSameOriginRequest(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";

  const origin = request.headers.get("origin");
  if (!origin) return true;
  if (origin === "null") return false;
  try {
    const originHost = new URL(origin).host;
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? new URL(request.url).host;
    return originHost === host;
  } catch {
    return false;
  }
}
