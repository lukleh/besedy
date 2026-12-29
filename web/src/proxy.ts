import { normalizeWebVersion } from "@/lib/service-worker/version";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getFirstHeaderValue, getRateLimitClientKey, getRequestIp, getRuntimeEnv } from "./lib/security/request-client";
import { checkRateLimit } from "./lib/security/rate-limit";
import { isMcpEnabled } from "./lib/mcp/config";
import { constantTimeEqual } from "./lib/security/constant-time";
import {
  resolveRequestAuth,
} from "./lib/auth/request-auth";
import { validateMutationSource } from "./lib/api/csrf";
import { notFound } from "./lib/api/errors";
import { applyAuthCleanup } from "./lib/auth/response-cleanup";
import {
  getAllowlistRejectionParam,
  sanitizeAppRelativePath,
  sanitizePostAuthCallbackPath,
} from "./lib/auth/oauth-routing";

/**
 * Format timestamp for access log.
 */
function formatTimestamp(): string {
  const now = new Date();
  return now.toISOString().replace("T", " ").substring(0, 19);
}

/**
 * Get client IP from request headers (Cloudflare/proxy aware).
 */
function getClientIp(req: NextRequest): string {
  return getRequestIp(req);
}

/** `/api` itself answers like `/api/...`: the JSON 404 of the API catch-all. */
function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

function isWellKnownPath(pathname: string): boolean {
  return pathname === "/.well-known" || pathname.startsWith("/.well-known/");
}

/**
 * Only browser document routes need the SSR locale cookie. Emitting `Set-Cookie`
 * on `/api/*` or `/.well-known/*` causes non-browser OAuth/MCP HTTP clients
 * with a cookie jar to echo `Cookie: NEXT_LOCALE=...` on `POST /oauth2/token`,
 * which Better Auth treats as a browser session and rejects without `Origin`.
 */
function shouldSetLocaleCookie(pathname: string): boolean {
  return (
    !isApiPath(pathname) &&
    !isWellKnownPath(pathname) &&
    pathname !== "/robots.txt"
  );
}

function isMutationMethod(method: string): boolean {
  return (
    method === "POST" ||
    method === "PUT" ||
    method === "PATCH" ||
    method === "DELETE"
  );
}

const INTERNAL_SERVICE_PREFIX = "/api/internal/";

// The web container's name in every Compose instance (web/docker-compose.yml).
const WEB_CONTAINER_HOSTNAME = /^besedy-[a-z0-9-]+-web$/;

/**
 * Hostname filter for the internal service routes. Their callers address web
 * on loopback (the ingest worker) or by its container name (the jobs API),
 * while the tunnel forwards public requests under the public hostname. Under
 * any other Host the route is answered as if it did not exist. This narrows
 * who reaches the routes; it does not identify the caller, which is what the
 * bearer check in each handler is for.
 */
function isInternalServiceHost(req: NextRequest): boolean {
  const host = (req.headers.get("host") ?? req.nextUrl.host).toLowerCase();
  if (host.startsWith("[")) return host === "[::1]" || host.startsWith("[::1]:");
  const hostname = host.split(":")[0];
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    WEB_CONTAINER_HOSTNAME.test(hostname)
  );
}

function isAuthorizedInternalServiceRequest(req: NextRequest): boolean {
  // Service-to-service routes (jobs API, Prefect workers) carry no browser
  // Origin/Referer; the shared bearer secret is their whole trust boundary.
  if (!req.nextUrl.pathname.startsWith(INTERNAL_SERVICE_PREFIX)) {
    return false;
  }

  const expected = process.env.BESEDY_JOB_SERVICE_SECRET?.trim();
  if (!expected) return false;
  const authHeader = req.headers.get("authorization");
  return authHeader !== null && constantTimeEqual(authHeader, `Bearer ${expected}`);
}

function isEnabledMcpPostRequest(req: NextRequest): boolean {
  // Check the route before parsing MCP configuration. A malformed MCP-only
  // setting must not break unrelated web mutations.
  if (req.nextUrl.pathname !== "/api/mcp" || req.method !== "POST") {
    return false;
  }

  return isMcpEnabled();
}

// Query params safe to log - everything else gets redacted.
const SAFE_LOG_PARAMS = new Set([
  "page",
  "limit",
  "status",
  "sort",
  "order",
  "group",
  "source",
  "variant",
  "format",
  "download",
  "backend",
  "actionable",
  "verified",
  "artist",
  "album",
]);

/**
 * Redact sensitive query parameters for logging.
 */
function redactQueryParams(searchParams: URLSearchParams): string {
  if (searchParams.size === 0) return "";

  const redacted = new URLSearchParams();
  for (const [key, value] of searchParams) {
    if (SAFE_LOG_PARAMS.has(key)) {
      redacted.set(key, value);
    } else {
      redacted.set(key, "[REDACTED]");
    }
  }
  return `?${redacted.toString()}`;
}

type LoggedStatus = number | "pass";

/**
 * Log HTTP request in standard access log format.
 *
 * Pass-through requests use "pass" because middleware cannot see the final
 * downstream status after NextResponse.next().
 */
function logRequest(req: NextRequest, status: LoggedStatus, durationMs: number): void {
  const ip = getClientIp(req);
  const method = req.method;
  const pathname = req.nextUrl.pathname;
  const search = redactQueryParams(req.nextUrl.searchParams);
  const timestamp = formatTimestamp();
  console.log(
    `[${timestamp}] ${method} ${pathname}${search} ${status} ${durationMs}ms ${ip}`
  );
}

// Routes that don't require authentication.
const publicRoutes = [
  "/auth/signin",
  "/auth/mcp-signin",
  "/auth/mcp-consent",
  "/auth/complete",
  "/auth/blocked",
  "/auth/pending",
  "/auth/unauthorized",
  "/auth/no-access",
  "/mock-oauth",
  "/robots.txt",
  "/.well-known/security.txt",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
];

// Public API routes.
const publicApiRoutes = ["/api/health", "/api/version"];

// Supported locales (must match i18n/routing.ts).
const SUPPORTED_LOCALES = ["en", "cs"] as const;
const DEFAULT_LOCALE = "en";
const LOCALE_COOKIE_NAME = "NEXT_LOCALE";
const LOCALE_COOKIE_MAX_AGE = 31536000; // 1 year in seconds

// Rate limit configuration for auth endpoints.
const AUTH_RATE_LIMIT = 30;
const AUTH_RATE_WINDOW_MS = 60 * 1000;
// Disable auth rate limiting in dev/test environments.
const runtimeEnv = getRuntimeEnv();
const isDevelopment = runtimeEnv !== "production";
const isProduction = runtimeEnv === "production";
/**
 * Detect locale from Accept-Language header.
 */
function detectLocaleFromHeader(acceptLanguage: string | null): string {
  if (!acceptLanguage) return DEFAULT_LOCALE;

  const languages = acceptLanguage.split(",").map((lang) => {
    const [code] = lang.trim().split(";");
    return code.split("-")[0];
  });

  for (const lang of languages) {
    if (SUPPORTED_LOCALES.includes(lang as (typeof SUPPORTED_LOCALES)[number])) {
      return lang;
    }
  }

  return DEFAULT_LOCALE;
}

/**
 * Set locale cookie on response if not already set.
 */
function handleLocale(req: NextRequest, response: NextResponse): string {
  const existingLocale = req.cookies.get(LOCALE_COOKIE_NAME)?.value;
  if (
    existingLocale &&
    SUPPORTED_LOCALES.includes(
      existingLocale as (typeof SUPPORTED_LOCALES)[number]
    )
  ) {
    return existingLocale;
  }

  const detectedLocale = detectLocaleFromHeader(
    req.headers.get("accept-language")
  );
  response.cookies.set(LOCALE_COOKIE_NAME, detectedLocale, {
    path: "/",
    maxAge: LOCALE_COOKIE_MAX_AGE,
    sameSite: "lax",
    secure: isProduction,
  });

  return detectedLocale;
}

/**
 * Generate a per-request CSP nonce (base64). Uses Web Crypto so it works on
 * both the Edge and Node runtimes.
 */
function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Build the Content-Security-Policy for a request nonce. script-src uses the
 * nonce + 'strict-dynamic' (no 'unsafe-inline'); 'unsafe-eval' stays dev-only.
 * style-src still allows 'unsafe-inline' (out of scope; framework injects styles).
 */
function isDownloadsShellWarmRequest(req: NextRequest): boolean {
  return (
    req.nextUrl.pathname === "/downloads" &&
    req.nextUrl.searchParams.get("warm") === "1"
  );
}

function buildCsp(nonce: string, allowSameOriginFrame = false): string {
  const scriptSrc = isDevelopment
    ? `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval'`
    : `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`;
  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://www.google.com https://*.googleusercontent.com https://avatars.githubusercontent.com https://lh3.googleusercontent.com",
    "font-src 'self'",
    "connect-src 'self'",
    "media-src 'self' blob: data:",
    "object-src 'none'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    allowSameOriginFrame ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "report-to csp-endpoint",
    "report-uri /api/csp-report",
  ].join("; ");
}

/**
 * Pass-through response that carries the CSP nonce on the request headers so
 * Next.js applies it to its framework scripts during SSR.
 */
function nextWithNonce(req: NextRequest, nonce: string): NextResponse {
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  headers.set(
    "Content-Security-Policy",
    buildCsp(nonce, isDownloadsShellWarmRequest(req))
  );
  return NextResponse.next({ request: { headers } });
}

/**
 * Add security headers to response.
 */
function addSecurityHeaders(
  req: NextRequest,
  response: NextResponse,
  nonce: string
): NextResponse {
  if (!isApiPath(req.nextUrl.pathname)) {
    response.headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
  }

  response.headers.set(
    "X-Web-Version",
    normalizeWebVersion(process.env.WEB_VERSION) ?? "unknown"
  );
  const allowSameOriginFrame = isDownloadsShellWarmRequest(req);
  response.headers.set(
    "X-Frame-Options",
    allowSameOriginFrame ? "SAMEORIGIN" : "DENY"
  );
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("X-XSS-Protection", "1; mode=block");
  response.headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()"
  );

  const forwardedProto = getFirstHeaderValue(req.headers.get("x-forwarded-proto"));
  const forwardedHost = getFirstHeaderValue(req.headers.get("x-forwarded-host"));
  const protocol = forwardedProto ?? req.nextUrl.protocol.replace(":", "");
  const host = forwardedHost ?? req.headers.get("host") ?? req.nextUrl.host;
  const reportingEndpoint = `${protocol}://${host}/api/csp-report`;
  response.headers.set("Reporting-Endpoints", `csp-endpoint="${reportingEndpoint}"`);
  response.headers.set(
    "Content-Security-Policy",
    buildCsp(nonce, allowSameOriginFrame)
  );

  if (isProduction) {
    response.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }

  return response;
}

export async function proxy(req: NextRequest) {
  const startTime = Date.now();
  const nonce = generateNonce();
  const { pathname } = req.nextUrl;
  const error = req.nextUrl.searchParams.get("error");
  const errorDescription = req.nextUrl.searchParams.get("error_description");
  const allowlistRejection = getAllowlistRejectionParam(error, errorDescription);
  const callbackUrl = sanitizePostAuthCallbackPath(
    req.nextUrl.searchParams.get("callbackUrl")
  );
  const currentRouteWithQuery = sanitizeAppRelativePath(`${pathname}${req.nextUrl.search}`);

  const logAndReturn = (response: NextResponse, status?: LoggedStatus): NextResponse => {
    const duration = Date.now() - startTime;
    logRequest(req, status ?? response.status, duration);
    return response;
  };

  // Sign-in page: authenticated users are redirected away.
  if (pathname === "/auth/signin") {
    if (allowlistRejection) {
      const response = NextResponse.redirect(
        new URL(
          `/auth/unauthorized?error=${encodeURIComponent(allowlistRejection)}`,
          req.url
        )
      );
      handleLocale(req, response);
      return logAndReturn(addSecurityHeaders(req, response, nonce), 307);
    }

    const authResult = await resolveRequestAuth(req, { surface: "middleware" });
    if (authResult.authenticated) {
      const response = NextResponse.redirect(new URL(callbackUrl, req.url));
      handleLocale(req, response);
      return logAndReturn(addSecurityHeaders(req, response, nonce), 307);
    }

    const response = nextWithNonce(req, nonce);
    await applyAuthCleanup(req, response, authResult);
    handleLocale(req, response);
    return logAndReturn(addSecurityHeaders(req, response, nonce), "pass");
  }

  if (publicRoutes.some((route) => pathname.startsWith(route))) {
    const response = nextWithNonce(req, nonce);
    if (shouldSetLocaleCookie(pathname)) {
      handleLocale(req, response);
    }
    return logAndReturn(addSecurityHeaders(req, response, nonce), "pass");
  }

  // Unmatched /.well-known/* probes (e.g. /.well-known/openid-configuration)
  // are machine discovery requests, never browser pages: answer 404 directly
  // instead of redirecting to /auth/signin with Set-Cookie: NEXT_LOCALE.
  if (isWellKnownPath(pathname)) {
    const response =
      req.method === "HEAD"
        ? new NextResponse(null, { status: 404 })
        : notFound("Well-known resource");
    return logAndReturn(addSecurityHeaders(req, response, nonce), 404);
  }

  if (publicApiRoutes.some((route) => pathname === route)) {
    const response = nextWithNonce(req, nonce);
    return logAndReturn(addSecurityHeaders(req, response, nonce), "pass");
  }

  // Allow Better Auth API routes with rate limiting.
  if (pathname.startsWith("/api/auth")) {
    const clientKey = getRateLimitClientKey(req);

    if (
      !isDevelopment &&
      !checkRateLimit(`auth:${clientKey}`, AUTH_RATE_LIMIT, AUTH_RATE_WINDOW_MS)
    ) {
      const response = new NextResponse("Too Many Requests", { status: 429 });
      response.headers.set("Retry-After", "60");
      return logAndReturn(addSecurityHeaders(req, response, nonce), 429);
    }

    const response = nextWithNonce(req, nonce);
    return logAndReturn(addSecurityHeaders(req, response, nonce), "pass");
  }

  // Non-auth APIs are not redirected by middleware; route handlers return 401/403.
  if (isApiPath(pathname)) {
    if (pathname.startsWith(INTERNAL_SERVICE_PREFIX) && !isInternalServiceHost(req)) {
      return logAndReturn(addSecurityHeaders(req, notFound("API route"), nonce));
    }

    if (
      isMutationMethod(req.method) &&
      !isAuthorizedInternalServiceRequest(req) &&
      // MCP is bearer-only. Let its route handler produce the OAuth challenge
      // for the initial unauthenticated request instead of applying the
      // browser-cookie CSRF policy here.
      !isEnabledMcpPostRequest(req)
    ) {
      const sourceError = validateMutationSource(req);
      if (sourceError) {
        return logAndReturn(addSecurityHeaders(req, sourceError, nonce));
      }
    }

    const response = nextWithNonce(req, nonce);
    return logAndReturn(addSecurityHeaders(req, response, nonce), "pass");
  }

  // Protected pages.
  const authResult = await resolveRequestAuth(req, { surface: "middleware" });
  if (!authResult.authenticated) {
    const signInUrl = new URL("/auth/signin", req.url);
    signInUrl.searchParams.set("callbackUrl", currentRouteWithQuery);
    const response = NextResponse.redirect(signInUrl);
    await applyAuthCleanup(req, response, authResult);
    handleLocale(req, response);
    return logAndReturn(addSecurityHeaders(req, response, nonce), 307);
  }

  const response = nextWithNonce(req, nonce);
  handleLocale(req, response);
  return logAndReturn(addSecurityHeaders(req, response, nonce), "pass");
}

export const config = {
  matcher: [
    "/((?!api/csp-report(?:/client-error)?/?$|_next/static|_next/image|favicon.ico|sw\\.js|manifest\\.webmanifest|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
