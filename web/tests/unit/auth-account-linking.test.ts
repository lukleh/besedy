import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import type { GoogleProfile } from "better-auth/social-providers";
import { describe, expect, it } from "vitest";
import { auth } from "@/lib/auth";

const BASE_URL = "https://besedy.example";
const EMAIL = "listener@besedy.example";

// The configured linking rules behind the real Better Auth sign-in endpoint,
// with a Google provider that reports the given profile.
async function signInWithGoogle(emailVerified: boolean) {
  const now = new Date();
  const db: Record<string, Record<string, unknown>[]> = {
    user: [
      {
        id: "user-1",
        email: EMAIL,
        emailVerified: true,
        name: "Listener",
        createdAt: now,
        updatedAt: now,
      },
    ],
    session: [],
    account: [],
    verification: [],
  };
  const server = betterAuth({
    baseURL: BASE_URL,
    secret: "test-secret-with-at-least-32-characters",
    database: memoryAdapter(db),
    account: auth.options.account,
    socialProviders: {
      google: {
        clientId: "client",
        clientSecret: "secret",
        verifyIdToken: async () => true,
        getUserInfo: async () => ({
          user: { email: EMAIL, name: "Listener", emailVerified },
          data: { sub: "google-1", email: EMAIL, email_verified: emailVerified } as GoogleProfile,
        }),
      },
    },
  });
  const response = await server.handler(
    new Request(`${BASE_URL}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({ provider: "google", idToken: { token: "token" } }),
    })
  );
  return { response, db };
}

describe("linking a Google account to an existing user", () => {
  it("links an address that Google has verified", async () => {
    const { response, db } = await signInWithGoogle(true);

    expect(response.status).toBe(200);
    expect(db.account).toMatchObject([{ userId: "user-1", providerId: "google" }]);
    expect(db.session).toHaveLength(1);
  });

  it("does not link or sign in with an unverified address", async () => {
    const { response, db } = await signInWithGoogle(false);

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message: "account not linked" });
    expect(db.account).toHaveLength(0);
    expect(db.session).toHaveLength(0);
  });
});
