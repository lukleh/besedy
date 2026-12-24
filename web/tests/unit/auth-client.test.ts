/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signInSocial: vi.fn(),
  oauth2Consent: vi.fn(),
  useSession: vi.fn(),
  signOut: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("better-auth/react", () => ({
  createAuthClient: vi.fn(() => ({
    signIn: {
      social: mocks.signInSocial,
    },
    oauth2: {
      consent: mocks.oauth2Consent,
    },
    useSession: mocks.useSession,
    signOut: mocks.signOut,
    getSession: mocks.getSession,
  })),
}));

describe("auth client", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.signInSocial.mockReset();
    mocks.oauth2Consent.mockReset();
    mocks.signOut.mockReset();
    delete process.env.NEXT_PUBLIC_APP_ENV;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses mock OAuth flow in non-production environments", async () => {
    const { signInWithOAuth } = await import("@/lib/auth/client");

    await signInWithOAuth("/catalog");

    expect(mocks.signInSocial).toHaveBeenCalledWith({
      provider: "mock-oauth",
      callbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
      errorCallbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
    });
  });

  it("uses Google OAuth flow in production", async () => {
    process.env.NEXT_PUBLIC_APP_ENV = "production";

    const { signInWithOAuth } = await import("@/lib/auth/client");

    await signInWithOAuth("/catalog");

    expect(mocks.signInSocial).toHaveBeenCalledWith({
      provider: "google",
      callbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
      errorCallbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
    });
  });

  it("uses Google OAuth flow when mock OAuth is explicitly disabled", async () => {
    const { signInWithOAuth } = await import("@/lib/auth/client");

    await signInWithOAuth("/catalog", { useMockOAuth: false });

    expect(mocks.signInSocial).toHaveBeenCalledWith({
      provider: "google",
      callbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
      errorCallbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
    });
  });

  it("sanitizes unsafe callback paths for mock OAuth flow", async () => {
    const { signInWithOAuth } = await import("@/lib/auth/client");

    await signInWithOAuth("https://evil.example");

    expect(mocks.signInSocial).toHaveBeenCalledWith({
      provider: "mock-oauth",
      callbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
      errorCallbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
    });
  });

  it("allows only safe app-relative callback paths", async () => {
    const { sanitizeAppRelativePath, sanitizePostAuthCallbackPath } = await import(
      "@/lib/auth/client"
    );

    expect(sanitizeAppRelativePath("/settings")).toBe("/settings");
    expect(sanitizeAppRelativePath("https://evil.example")).toBe("/catalog");
    expect(sanitizeAppRelativePath("//evil.example")).toBe("/catalog");
    expect(sanitizeAppRelativePath("/\\evil")).toBe("/catalog");
    expect(sanitizeAppRelativePath("/catalog/../api/auth/session")).toBe("/api/auth/session");
    expect(sanitizeAppRelativePath("/settings/../../auth/signin")).toBe("/auth/signin");
    expect(sanitizePostAuthCallbackPath("/settings")).toBe("/settings");
    expect(sanitizePostAuthCallbackPath("/auth")).toBe("/catalog");
    expect(sanitizePostAuthCallbackPath("/auth/signin")).toBe("/catalog");
    expect(sanitizePostAuthCallbackPath("/api")).toBe("/catalog");
    expect(sanitizePostAuthCallbackPath("/api/auth/session")).toBe("/catalog");
    expect(sanitizePostAuthCallbackPath("/catalog/../api/auth/session")).toBe("/catalog");
    expect(sanitizePostAuthCallbackPath("/settings/../../auth/signin")).toBe("/catalog");
    expect(sanitizePostAuthCallbackPath("/%2e%2e/api/auth/session")).toBe("/catalog");
  });

  it.each([
    "/.//other.example/page",
    "/x/..//other.example/page",
    "/%2e//other.example/page",
    "/x/%2E%2e//other.example/page",
    "/.///other.example/page",
    "/x/..//other.example/api/auth/session",
  ])("rejects %s, which normalizes to a protocol-relative URL", async (path) => {
    const { sanitizeAppRelativePath, sanitizePostAuthCallbackPath } = await import(
      "@/lib/auth/client"
    );

    expect(sanitizeAppRelativePath(path)).toBe("/catalog");
    expect(sanitizePostAuthCallbackPath(path)).toBe("/catalog");
  });

  it("keeps the query and hash of an accepted path", async () => {
    const { sanitizePostAuthCallbackPath } = await import("@/lib/auth/client");

    expect(sanitizePostAuthCallbackPath("/catalog/./events?q=a//b#t=1//2")).toBe(
      "/catalog/events?q=a//b#t=1//2"
    );
  });

  it("surfaces OAuth bootstrap failures", async () => {
    mocks.signInSocial.mockRejectedValueOnce(new Error("boom"));

    const { signInWithOAuth } = await import("@/lib/auth/client");

    await expect(signInWithOAuth("/catalog")).rejects.toThrow("boom");
  });

  it("continues MCP authorization with the selected sign-in provider", async () => {
    const { signInForMcpAuthorization } = await import("@/lib/auth/client");

    await signInForMcpAuthorization(false);

    expect(mocks.signInSocial).toHaveBeenCalledWith({
      provider: "google",
      errorCallbackURL: "/auth/complete?callbackUrl=%2Fcatalog",
    });
  });

  it("submits the MCP consent decision through the OAuth provider client", async () => {
    const { respondToMcpConsent } = await import("@/lib/auth/client");

    await respondToMcpConsent(true);

    expect(mocks.oauth2Consent).toHaveBeenCalledWith({ accept: true });
  });

  it("validates signed MCP requests before trusting client metadata", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          client_id: "https://client.example/metadata.json",
          client_name: "Example client",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const { validateMcpAuthorizationRequest } = await import("@/lib/auth/client");

    await expect(
      validateMcpAuthorizationRequest(
        "https://client.example/metadata.json",
        "client_id=https%3A%2F%2Fclient.example%2Fmetadata.json&sig=signed"
      )
    ).resolves.toMatchObject({ client_name: "Example client" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/oauth2/public-client-prelogin",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"oauth_query"'),
      })
    );
  });

  it("rejects MCP client metadata when signed-query validation fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
    );
    const { validateMcpAuthorizationRequest } = await import("@/lib/auth/client");

    await expect(
      validateMcpAuthorizationRequest("spoofed-client", "sig=forged")
    ).rejects.toThrow("Invalid MCP authorization request");
  });

  it("clears offline caches during sign out before redirecting", async () => {
    const keys = vi.fn().mockResolvedValue([
      "besedy-audio-v3",
      "besedy-transcript-v1",
      "besedy-audio-v5",
      "besedy-data-v1",
      "besedy-shell-v1",
      "besedy-static-v1",
      "besedy-offline-shell-v1",
      "besedy-offline-static-v1",
      "unrelated-cache",
    ]);
    const del = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("caches", { keys, delete: del });
    Object.defineProperty(window, "caches", {
      value: (globalThis as { caches: unknown }).caches,
      configurable: true,
    });

    const postMessage = vi.fn();
    const close = vi.fn();
    class BroadcastChannelMock {
      postMessage = postMessage;
      close = close;
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", BroadcastChannelMock);
    document.cookie = "besedy_last_route=%2Fcatalog%2Fc1;path=/";

    const { signOutAndRedirect } = await import("@/lib/auth/client");

    await signOutAndRedirect().catch(() => {
      // jsdom does not implement full navigation; ignore redirect errors.
    });

    expect(mocks.signOut).toHaveBeenCalled();
    expect(keys).toHaveBeenCalled();
    expect(del).toHaveBeenCalledWith("besedy-audio-v3");
    expect(del).toHaveBeenCalledWith("besedy-transcript-v1");
    // Protected offline content goes; public build assets stay.
    expect(del).toHaveBeenCalledWith("besedy-audio-v5");
    expect(del).toHaveBeenCalledWith("besedy-data-v1");
    expect(del).toHaveBeenCalledWith("besedy-shell-v1");
    expect(del).toHaveBeenCalledWith("besedy-offline-shell-v1");
    expect(del).toHaveBeenCalledWith("besedy-static-v1");
    expect(del).not.toHaveBeenCalledWith("besedy-offline-static-v1");
    expect(del).not.toHaveBeenCalledWith("unrelated-cache");
    expect(postMessage).toHaveBeenCalledWith({ type: "signout" });
    expect(document.cookie).not.toContain("besedy_last_route=");
  });

  it("clears offline caches on cross-tab signout events", async () => {
    const keys = vi.fn().mockResolvedValue(["besedy-audio-v3"]);
    const del = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("caches", { keys, delete: del });
    Object.defineProperty(window, "caches", {
      value: (globalThis as { caches: unknown }).caches,
      configurable: true,
    });

    const handlers = new Set<(event: MessageEvent<unknown>) => void>();
    class BroadcastChannelMock {
      addEventListener(_type: string, handler: (event: MessageEvent<unknown>) => void) {
        handlers.add(handler);
      }
      removeEventListener(_type: string, handler: (event: MessageEvent<unknown>) => void) {
        handlers.delete(handler);
      }
      postMessage = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", BroadcastChannelMock);

    const { subscribeToAuthEvents } = await import("@/lib/auth/client");
    const onSignOut = vi.fn();
    const unsubscribe = subscribeToAuthEvents(onSignOut);

    for (const handler of handlers) {
      handler({ data: { type: "signout" } } as MessageEvent<unknown>);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(keys).toHaveBeenCalled();
    expect(del).toHaveBeenCalledWith("besedy-audio-v3");
    expect(onSignOut).toHaveBeenCalledTimes(1);

    unsubscribe();
  });
});
