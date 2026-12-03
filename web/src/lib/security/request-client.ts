import type { NextRequest } from "next/server";
import { SECURE_COOKIE_PREFIX } from "better-auth/cookies";
import { AUTH_COOKIE_PREFIX } from "../auth/constants";

const TRUST_PROXY_HEADERS = process.env.TRUST_PROXY_HEADERS === "true";

export function getFirstHeaderValue(value: string | null): string | null {
  if (!value) return null;
  return value.split(",")[0].trim();
}

function getDirectClientIp(req: NextRequest): string | null {
  const candidate = (req as NextRequest & { ip?: string }).ip;
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getForwardedClientIp(req: NextRequest): string | null {
  return (
    getFirstHeaderValue(req.headers.get("cf-connecting-ip")) ||
    getFirstHeaderValue(req.headers.get("x-forwarded-for")) ||
    getFirstHeaderValue(req.headers.get("x-real-ip"))
  );
}

/**
 * Resolve request IP for observability.
 *
 * For logs we keep a best-effort value even when proxy header trust is disabled.
 */
export function getRequestIp(req: NextRequest): string {
  const directIp = getDirectClientIp(req);
  if (directIp) return directIp;
  return getForwardedClientIp(req) || "unknown";
}

function hashFingerprint(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function getRateLimitFallbackKey(req: NextRequest): string {
  const sessionCookieName = `${AUTH_COOKIE_PREFIX}.session_token`;
  const secureSessionCookieName = `${SECURE_COOKIE_PREFIX}${sessionCookieName}`;
  const sessionToken =
    req.cookies.get(sessionCookieName)?.value ??
    req.cookies.get(secureSessionCookieName)?.value ??
    "";

  const seed = [
    sessionToken.slice(0, 32),
    getFirstHeaderValue(req.headers.get("user-agent")) ?? "",
    getFirstHeaderValue(req.headers.get("accept-language")) ?? "",
    getFirstHeaderValue(req.headers.get("sec-ch-ua")) ?? "",
    getFirstHeaderValue(req.headers.get("sec-ch-ua-platform")) ?? "",
    // Untrusted forwarding headers are used only to avoid global "unknown"
    // buckets when direct client IP is unavailable.
    getForwardedClientIp(req) ?? "",
  ]
    .filter((part) => part.length > 0)
    .join("|");

  if (!seed) return "unknown";
  return `fp:${hashFingerprint(seed)}`;
}

/**
 * Resolve stable rate-limit key for the current client.
 *
 * Forwarded headers are only considered authoritative for IP keys when
 * TRUST_PROXY_HEADERS=true.
 */
export function getRateLimitClientKey(req: NextRequest): string {
  const directIp = getDirectClientIp(req);
  if (directIp) {
    return `ip:${directIp}`;
  }

  if (TRUST_PROXY_HEADERS) {
    const forwardedIp = getForwardedClientIp(req);
    if (forwardedIp) {
      return `ip:${forwardedIp}`;
    }
  }

  return getRateLimitFallbackKey(req);
}

type RuntimeEnv = "development" | "test" | "production";

export function getRuntimeEnv(): RuntimeEnv {
  const appEnv = process.env.APP_ENV;
  if (appEnv === "production" || appEnv === "development" || appEnv === "test") {
    return appEnv;
  }
  if (process.env.NODE_ENV === "production") return "production";
  if (process.env.NODE_ENV === "test") return "test";
  return "development";
}
