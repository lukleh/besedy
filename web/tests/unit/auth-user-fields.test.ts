import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { auth } from "@/lib/auth";

const BASE_URL = "https://besedy.example";

// The configured user fields behind the real Better Auth endpoints. Password
// sign-up only provides a session here; the app itself does not enable it.
async function signedInUser() {
  const db: Record<string, Record<string, unknown>[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
  };
  const server = betterAuth({
    baseURL: BASE_URL,
    secret: "test-secret-with-at-least-32-characters",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    user: auth.options.user,
  });
  const post = (path: string, body: unknown, cookie = "") =>
    server.handler(
      new Request(`${BASE_URL}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL, cookie },
        body: JSON.stringify(body),
      })
    );

  const signUp = await post("/sign-up/email", {
    email: "listener@besedy.example",
    password: "correct-horse-battery",
    name: "Listener",
  });
  expect(signUp.status).toBe(200);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return { user: db.user[0], update: (body: unknown) => post("/update-user", body, cookie) };
}

describe("server-managed user fields", () => {
  it.each([
    ["status", "ACTIVE"],
    ["isSuperadmin", true],
    ["isAdmin", true],
    ["invitedById", "someone"],
    ["invitedAt", "2026-01-01T00:00:00.000Z"],
    ["activatedAt", "2026-01-01T00:00:00.000Z"],
    ["lastLoginAt", "2026-01-01T00:00:00.000Z"],
  ])("rejects %s from the signed-in user", async (field, value) => {
    const { user, update } = await signedInUser();
    const before = user[field];

    const response = await update({ [field]: value });

    expect(response.status).toBe(400);
    expect(user[field]).toEqual(before);
  });

  it("covers every custom field and still accepts the name", async () => {
    const fields = Object.values(auth.options.user.additionalFields);
    expect(fields.every((field) => field.input === false)).toBe(true);

    const { user, update } = await signedInUser();
    expect((await update({ name: "New name" })).status).toBe(200);
    expect(user.name).toBe("New name");
  });
});
