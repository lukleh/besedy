import { beforeEach, describe, expect, it, vi } from "vitest";
import { getWebVersionShare } from "@/lib/web-update/version-share";

const mocks = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock("@/lib/db", () => ({ default: { $queryRaw: mocks.queryRaw } }));

const VERSION = "web-v2-9171869b88ebca113b66e5505511f399b2a7863f";

describe("how many people have the current web version", () => {
  beforeEach(() => vi.clearAllMocks());

  it("asks how many of those seen came with the deployed version", async () => {
    vi.stubEnv("WEB_VERSION", VERSION);
    mocks.queryRaw.mockResolvedValue([{ current: 71, seen: 74 }]);
    expect(await getWebVersionShare()).toEqual({ current: 71, seen: 74 });
    expect(mocks.queryRaw.mock.calls[0][0].values[0]).toBe(VERSION);
  });

  it("says nothing when nobody was seen", async () => {
    vi.stubEnv("WEB_VERSION", VERSION);
    mocks.queryRaw.mockResolvedValue([{ current: 0, seen: 0 }]);
    expect(await getWebVersionShare()).toBeNull();
  });

  it("says nothing when the deployed version is not known", async () => {
    vi.stubEnv("WEB_VERSION", "");
    expect(await getWebVersionShare()).toBeNull();
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });
});
