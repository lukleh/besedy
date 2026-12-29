import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  resolveRequestAuth: vi.fn(),
  invalidateSessionById: vi.fn(),
}));

vi.mock("@/lib/security/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
}));

vi.mock("@/lib/auth/request-auth", () => ({
  resolveRequestAuth: mocks.resolveRequestAuth,
  invalidateSessionById: mocks.invalidateSessionById,
}));

describe("proxy security controls", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.APP_ENV = "production";
    process.env.BESEDY_MCP_ENABLED = "true";
    delete process.env.TRUST_PROXY_HEADERS;

    mocks.checkRateLimit.mockReturnValue(true);
    mocks.resolveRequestAuth.mockResolvedValue({
      authenticated: false,
      shouldInvalidateSession: false,
      shouldClearCookies: false,
      sessionId: null,
    });
  });

  it("enforces CSP header in production and removes unsafe-eval", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/health");
    const response = await proxy(request);

    const csp = response.headers.get("Content-Security-Policy");
    expect(csp).toBeTruthy();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("https://www.google.com");
    expect(csp).toContain("media-src 'self' blob: data:");
    expect(csp).not.toContain("'unsafe-eval'");
    // script-src is nonce + strict-dynamic, with no 'unsafe-inline'
    expect(csp).toMatch(/script-src [^;]*'nonce-[^']+'/);
    expect(csp).toContain("'strict-dynamic'");
    const scriptSrc = csp?.split(";").find((d: string) => d.trim().startsWith("script-src")) ?? "";
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(response.headers.get("Content-Security-Policy-Report-Only")).toBeNull();
  });

  it("forwards the same nonce on the request that the response CSP enforces", async () => {
    const { proxy } = await import("@/proxy");
    const request = new NextRequest("http://localhost/api/health");
    const response = await proxy(request);

    const csp = response.headers.get("Content-Security-Policy") ?? "";
    const cspNonce = csp.match(/script-src [^;]*'nonce-([^']+)'/)?.[1];
    expect(cspNonce).toBeTruthy();
    // NextResponse.next({ request: { headers } }) surfaces overridden request
    // headers as x-middleware-request-*. The nonce Next embeds on framework
    // scripts (read from the request CSP header) must equal the nonce the
    // browser enforces (the response CSP) — otherwise every inline script is
    // silently blocked in production.
    expect(response.headers.get("x-middleware-request-x-nonce")).toBe(cspNonce);
  });

  it("allows only the Downloads warm-up document in a same-origin frame", async () => {
    mocks.resolveRequestAuth.mockResolvedValue({
      authenticated: true,
      shouldInvalidateSession: false,
      shouldClearCookies: false,
      sessionId: "session-1",
    });
    const { proxy } = await import("@/proxy");

    const warmResponse = await proxy(
      new NextRequest("http://localhost/downloads?warm=1")
    );
    expect(warmResponse.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
    expect(warmResponse.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'self'"
    );

    const regularResponse = await proxy(
      new NextRequest("http://localhost/downloads")
    );
    expect(regularResponse.headers.get("X-Frame-Options")).toBe("DENY");
    expect(regularResponse.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'none'"
    );
  });

  it("does not trust forwarded IP headers by default for auth rate limiting", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/auth/session", {
      headers: {
        "x-forwarded-for": "203.0.113.20",
        "user-agent": "Mozilla/5.0",
      },
    });

    const response = await proxy(request);

    expect(response.status).toBe(200);
    const rateLimitKey = mocks.checkRateLimit.mock.calls[0]?.[0] as string;
    expect(rateLimitKey).toMatch(/^auth:fp:[0-9a-f]{8}$/);
  });

  it("treats /auth/complete as a public auth route", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/auth/complete?callbackUrl=%2Fcatalog");
    const response = await proxy(request);

    expect(response.status).toBe(200);
  });

  it("lets the bare /api path through to the API catch-all instead of the sign-in redirect", async () => {
    const { proxy } = await import("@/proxy");

    const response = await proxy(new NextRequest("http://localhost/api"));

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBeNull();
  });

  it("treats /robots.txt as a public route", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/robots.txt");
    const response = await proxy(request);

    expect(response.status).toBe(200);
    expect(mocks.resolveRequestAuth).not.toHaveBeenCalled();
  });

  it("returns to the admin page after sign-in", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/admin/people");
    const response = await proxy(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "http://localhost/auth/signin?callbackUrl=%2Fadmin%2Fpeople"
    );
    expect(response.headers.get("X-Web-Version")).toBeTruthy();
    expect(response.headers.get("X-Web-Version")).toBeTruthy();
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains"
    );
  });

  it("keeps non-admin protected pages on the sign-in redirect with callback state", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/catalog");
    const response = await proxy(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "http://localhost/auth/signin?callbackUrl=%2Fcatalog"
    );
    expect(response.headers.get("X-Web-Version")).toBeTruthy();
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("sanitizes signed-in signin redirects away from internal auth/api targets", async () => {
    mocks.resolveRequestAuth.mockResolvedValue({
      authenticated: true,
      shouldInvalidateSession: false,
      shouldClearCookies: false,
      sessionId: null,
    });
    const { proxy } = await import("@/proxy");

    const request = new NextRequest(
      "http://localhost/auth/signin?callbackUrl=%2Fapi%2Fauth%2Fsession"
    );
    const response = await proxy(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://localhost/catalog");
    expect(response.headers.get("X-Web-Version")).toBeTruthy();
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "default-src 'self'"
    );
  });

  it("normalizes dot-segment callback targets before signed-in signin redirects", async () => {
    mocks.resolveRequestAuth.mockResolvedValue({
      authenticated: true,
      shouldInvalidateSession: false,
      shouldClearCookies: false,
      sessionId: null,
    });
    const { proxy } = await import("@/proxy");

    const request = new NextRequest(
      "http://localhost/auth/signin?callbackUrl=%2Fcatalog%2F..%2Fapi%2Fauth%2Fsession"
    );
    const response = await proxy(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://localhost/catalog");
    expect(response.headers.get("X-Web-Version")).toBeTruthy();
  });

  it("shows the sign-in page for a signed-out visit that carries OAuth callback parameters", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest(
      "http://localhost/auth/signin?callbackUrl=%2Fsettings&error=state_not_found"
    );
    const response = await proxy(request);

    // Callback failures can be displayed directly by the sign-in page.
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("X-Web-Version")).toBeTruthy();
  });

  it("applies security headers to allowlist rejection redirects", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest(
      "http://localhost/auth/signin?error=access_denied&error_description=not_authorized%3Auser%40example.com"
    );
    const response = await proxy(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "http://localhost/auth/unauthorized?error=not_authorized%3Auser%40example.com"
    );
    expect(response.headers.get("X-Web-Version")).toBeTruthy();
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("streams only the report endpoints around Next's body-cloning proxy", async () => {
    const { config } = await import("@/proxy");
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    const matches = (url: string) => matcher.test(url);
    expect(matches("/api/csp-report")).toBe(false);
    expect(matches("/api/csp-report/client-error")).toBe(false);
    expect(matches("/api/csp-report-other")).toBe(true);
    expect(matches("/api/admin/ingest/uploads")).toBe(true);
  });

  it("rate limits CSP reporting endpoints", async () => {
    mocks.checkRateLimit.mockReturnValue(false);
    const { POST } = await import("@/app/api/csp-report/route");

    const request = new NextRequest("http://localhost/api/csp-report", {
      method: "POST",
      headers: {
        "user-agent": "Mozilla/5.0",
      },
    });

    const response = await POST(request);

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    const rateLimitKey = mocks.checkRateLimit.mock.calls[0]?.[0] as string;
    expect(rateLimitKey).toMatch(/^csp-report:fp:[0-9a-f]{8}$/);
  });

  it("rejects mutating API requests without a trusted source origin", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/preferences", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ theme: "system" }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: "Invalid request origin",
    });
  });

  it("allows authorized internal correction-index callbacks without browser origin", async () => {
    process.env.BESEDY_JOB_SERVICE_SECRET = "test-job-secret";
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/internal/correction/index-sync/complete", {
      method: "POST",
      headers: {
        authorization: "Bearer test-job-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ publicationId: "publication-1", status: "SUCCEEDED" }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(200);
  });

  it.each([
    ["besedy.example", 404],
    ["www.besedy.example:443", 404],
    ["192.168.1.20:3000", 404],
    ["[2001:db8::1]:3000", 404],
    // A single-label name is not enough: only the names the callers use pass.
    ["web:3000", 404],
    ["besedy-production-db:3000", 404],
    ["localhost:3002", 200],
    ["127.0.0.1:3000", 200],
    ["[::1]:3000", 200],
    ["besedy-production-web:3000", 200],
    ["besedy-test-web:3000", 200],
  ])("answers internal service routes only under the hosts their callers use (%s)", async (host, status) => {
    process.env.BESEDY_JOB_SERVICE_SECRET = "test-job-secret";
    const { proxy } = await import("@/proxy");

    // Even the right secret does not open the route under a public name.
    const request = new NextRequest(
      "http://localhost/api/internal/ingest/cmf9abcdefghijklmnopqrstu/complete",
      {
        method: "POST",
        headers: {
          host,
          authorization: "Bearer test-job-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "SUCCEEDED" }),
      }
    );

    expect((await proxy(request)).status).toBe(status);
  });

  it("allows authorized internal ingest completion callbacks without browser origin", async () => {
    process.env.BESEDY_JOB_SERVICE_SECRET = "test-job-secret";
    const { proxy } = await import("@/proxy");

    const request = new NextRequest(
      "http://localhost/api/internal/ingest/cmf9abcdefghijklmnopqrstu/complete",
      {
        method: "POST",
        headers: {
          authorization: "Bearer test-job-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "SUCCEEDED" }),
      }
    );

    const response = await proxy(request);

    expect(response.status).toBe(200);
  });

  it("rejects internal ingest completion callbacks with a wrong secret", async () => {
    process.env.BESEDY_JOB_SERVICE_SECRET = "test-job-secret";
    const { proxy } = await import("@/proxy");

    const request = new NextRequest(
      "http://localhost/api/internal/ingest/cmf9abcdefghijklmnopqrstu/complete",
      {
        method: "POST",
        headers: {
          authorization: "Bearer wrong-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "SUCCEEDED" }),
      }
    );

    const response = await proxy(request);

    expect(response.status).toBe(403);
  });

  it("rejects unauthenticated internal correction-index callbacks without browser origin", async () => {
    process.env.BESEDY_JOB_SERVICE_SECRET = "test-job-secret";
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/internal/correction/index-sync/complete", {
      method: "POST",
      headers: {
        authorization: "Bearer wrong-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ publicationId: "publication-1", status: "SUCCEEDED" }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: "Invalid request origin",
    });
  });

  it("allows bearer-authenticated MCP POST requests without a browser origin", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer mcp-access-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(200);
  });

  it("lets the MCP route issue an OAuth challenge without a browser origin", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(200);
  });

  it("does not exempt MCP bearer requests from CSRF when MCP is disabled", async () => {
    process.env.BESEDY_MCP_ENABLED = "false";
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer mcp-access-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(403);
  });

  it("does not parse malformed MCP configuration for unrelated mutations", async () => {
    process.env.BESEDY_MCP_ENABLED = "1";
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/preferences", {
      method: "PATCH",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({ theme: "system" }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(200);
  });

  it("allows mutating API requests from the same origin to reach the route handler", async () => {
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/preferences", {
      method: "PATCH",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({ theme: "system" }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "default-src 'self'"
    );
  });

  it("allows headerless mutating API requests in the test app environment", async () => {
    process.env.APP_ENV = "test";
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/preferences", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({ theme: "system" }),
    });

    const response = await proxy(request);

    expect(response.status).toBe(200);
  });

  it("uses forwarded headers only when TRUST_PROXY_HEADERS is enabled", async () => {
    process.env.TRUST_PROXY_HEADERS = "true";
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/auth/session", {
      headers: {
        "x-forwarded-for": "203.0.113.20, 198.51.100.2",
      },
    });

    const response = await proxy(request);

    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith("auth:ip:203.0.113.20", 30, 60_000);
  });

  it("logs pass-through requests distinctly from terminal middleware responses", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { proxy } = await import("@/proxy");

    const request = new NextRequest("http://localhost/api/health");
    const response = await proxy(request);

    expect(response.status).toBe(200);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(" GET /api/health pass "));

    logSpy.mockRestore();
  });

  it.each([
    "/.well-known/oauth-protected-resource/api/mcp",
    "/.well-known/oauth-authorization-server/api/auth",
    "/api/health",
    "/api/auth/oauth2/token",
    "/api/mcp",
    "/robots.txt",
  ])("does not emit NEXT_LOCALE Set-Cookie on non-document route %s", async (pathname) => {
    const { proxy } = await import("@/proxy");

    const response = await proxy(
      new NextRequest(`http://localhost${pathname}`, {
        headers: { "accept-language": "cs,en;q=0.8" },
      })
    );

    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("still sets NEXT_LOCALE on browser auth pages", async () => {
    const { proxy } = await import("@/proxy");

    const response = await proxy(
      new NextRequest("http://localhost/auth/mcp-signin", {
        headers: { "accept-language": "cs,en;q=0.8" },
      })
    );

    expect(response.headers.get("set-cookie")).toContain("NEXT_LOCALE=cs");
  });

  it.each([
    ["GET", "/.well-known/openid-configuration"],
    ["GET", "/.well-known/openid-configuration/api/auth"],
    ["HEAD", "/.well-known/openid-configuration"],
  ])("answers unknown well-known probe %s %s with 404 instead of a sign-in redirect", async (method, pathname) => {
    const { proxy } = await import("@/proxy");

    const response = await proxy(
      new NextRequest(`http://localhost${pathname}`, {
        method,
        headers: { "accept-language": "cs,en;q=0.8" },
      })
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(mocks.resolveRequestAuth).not.toHaveBeenCalled();
  });
});
