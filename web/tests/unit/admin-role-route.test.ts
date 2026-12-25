import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { DELETE, PUT } from "@/app/api/admin/users/[id]/admin-role/route";
import { getAdminCapability } from "@/lib/access/capabilities";
import { logAdminRoleEvent } from "@/lib/audit/logger";
import { requireAuth } from "@/lib/auth/permissions";
import prisma from "@/lib/db";

vi.mock("@/lib/auth/permissions", () => ({ requireAuth: vi.fn() }));
vi.mock("@/lib/access/capabilities", () => ({ getAdminCapability: vi.fn() }));
vi.mock("@/lib/audit/logger", () => ({ logAdminRoleEvent: vi.fn() }));
vi.mock("@/lib/db", () => ({ default: { user: { findUnique: vi.fn(), update: vi.fn() } } }));

const ACTOR = "superadmin-1";
const TARGET = "user-1";
const EMAIL = "user@example.com";

function givenTarget(target: { isAdmin: boolean; isSuperadmin?: boolean } | null, id = TARGET) {
  vi.mocked(prisma.user.findUnique).mockResolvedValue(
    (target && { id, email: EMAIL, isSuperadmin: false, ...target }) as never
  );
}

function put(body: unknown, id = TARGET) {
  return PUT(
    new NextRequest(`http://localhost/api/admin/users/${id}/admin-role`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
}

function remove(id = TARGET) {
  return DELETE(
    new NextRequest(`http://localhost/api/admin/users/${id}/admin-role`, { method: "DELETE" }),
    { params: Promise.resolve({ id }) }
  );
}

function auditEntry(action: "ADMIN_ROLE_GRANTED" | "ADMIN_ROLE_REVOKED") {
  return {
    actorId: ACTOR,
    action,
    targetUserId: TARGET,
    targetEmail: EMAIL,
    details: { email: EMAIL },
  };
}

describe("admin role route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(requireAuth).mockResolvedValue(ACTOR);
    vi.mocked(getAdminCapability).mockResolvedValue({
      canAccessAdmin: true,
      isSuperadmin: true,
    } as never);
    vi.mocked(prisma.user.update).mockImplementation(
      (({ data }: { data: { isAdmin: boolean } }) =>
        Promise.resolve({ id: TARGET, ...data })) as never
    );
    givenTarget({ isAdmin: false });
  });

  it("makes a person an administrator and records who did it", async () => {
    const response = await put({ isAdmin: true });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: TARGET, isAdmin: true });
    expect(prisma.user.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { id: TARGET }, data: { isAdmin: true } })
    );
    expect(logAdminRoleEvent).toHaveBeenCalledExactlyOnceWith(auditEntry("ADMIN_ROLE_GRANTED"));
  });

  it.each([
    ["PUT", () => put({ isAdmin: false })],
    ["DELETE", () => remove()],
  ])("takes the role away with %s and records who did it", async (_method, send) => {
    givenTarget({ isAdmin: true });

    expect((await send()).status).toBe(200);
    expect(prisma.user.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { id: TARGET }, data: { isAdmin: false } })
    );
    expect(logAdminRoleEvent).toHaveBeenCalledExactlyOnceWith(auditEntry("ADMIN_ROLE_REVOKED"));
  });

  it("records nothing when the role does not change", async () => {
    expect((await remove()).status).toBe(200);
    givenTarget({ isAdmin: true });
    expect((await put({ isAdmin: true })).status).toBe(200);

    expect(logAdminRoleEvent).not.toHaveBeenCalled();
  });

  describe.each([
    ["PUT", (id?: string) => put({ isAdmin: true }, id)],
    ["DELETE", (id?: string) => remove(id)],
  ])("%s is refused", (_method, send) => {
    async function expectRefused(request: Promise<Response>, status: number) {
      expect((await request).status).toBe(status);
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(logAdminRoleEvent).not.toHaveBeenCalled();
    }

    it("to an administrator who is not a superadmin", async () => {
      vi.mocked(getAdminCapability).mockResolvedValue({
        canAccessAdmin: true,
        isSuperadmin: false,
      } as never);
      await expectRefused(send(), 403);
      expect(getAdminCapability).toHaveBeenCalledWith(ACTOR);
    });

    it("to somebody who is not signed in", async () => {
      vi.mocked(requireAuth).mockRejectedValue({ message: "Unauthorized", statusCode: 401 });
      await expectRefused(send(), 401);
    });

    it("on a superadmin", async () => {
      givenTarget({ isAdmin: true, isSuperadmin: true });
      await expectRefused(send(), 400);
    });

    it("on oneself", async () => {
      givenTarget({ isAdmin: true }, ACTOR);
      await expectRefused(send(ACTOR), 400);
    });

    it("on a person who does not exist", async () => {
      givenTarget(null);
      await expectRefused(send(), 404);
    });
  });

  it.each([{}, { isAdmin: "true" }, { isAdmin: null }])("refuses the body %j", async (body) => {
    expect((await put(body)).status).toBe(400);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
