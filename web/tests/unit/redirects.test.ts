import { describe, expect, it } from "vitest";
// @ts-expect-error Next.js ships the matcher it uses for redirects without types.
import { pathToRegexp } from "next/dist/compiled/path-to-regexp";
import nextConfig from "../../next.config";

/** Where an old address leads, or undefined when it is not redirected. */
async function leadsTo(path: string) {
  const redirects = await nextConfig.redirects!();
  return redirects.find(({ source }) => pathToRegexp(source, [], { strict: true }).test(path))?.destination;
}

describe("addresses of the pages that Operations replaced", () => {
  it.each([
    ["/admin/audit", "/admin/operations"],
    ["/admin/client-errors", "/admin/operations?tab=errors"],
    ["/admin/web-updates", "/admin/operations?tab=errors"],
    ["/admin/mcp", "/admin/operations?tab=ai"],
  ])("%s leads to %s", async (from, to) => {
    expect(await leadsTo(from)).toBe(to);
  });

  it("leaves one entry of the history where it is", async () => {
    expect(await leadsTo("/admin/audit/cmabc123")).toBeUndefined();
  });
});
