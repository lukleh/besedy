/**
 * Every page, in both languages and themes: nothing cut off, covered, too small
 * to tap, hard to read, untranslated or missing. It does not judge whether a
 * page looks good, only that it is not broken.
 */
import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect } from "./helpers/base-test";
import { getUserIdByEmail, loginAs, pool, ROLE_EMAILS, type UserRole } from "./helpers/auth";
import { acceptConsent, correctionPath, openWorkspace } from "./helpers/correction";
import { FIRST_RECORDING, LONG_RECORDING, TEST_CATALOG_ID, TEST_EVENTS, URLS } from "./helpers/fixtures";
import { findLayoutProblems } from "./helpers/layout";
import { waitForPageReady } from "./helpers/navigation";

interface Visit {
  /** Where to go, or how to find out. */
  to: string | ((page: Page) => Promise<string>);
  /** Who looks at it; the superadmin sees the most. Null is signed out. */
  as?: UserRole | null;
  /** Test id of what only a large screen shows, to be sure it is the real page. */
  shows?: string;
  /** Keeps it apart from the tests in other files that use the same data. */
  lock?: string;
}

const event = (suffix = "") => async () => {
  const { rows } = await pool.query("SELECT id FROM catalog_event WHERE title = $1", [TEST_EVENTS[0].title]);
  return `${URLS.event(rows[0].id)}${suffix}`;
};
/** An audit page, after an entry about a recording, whose long id has to fit. */
const audit = (detail: boolean) => async (page: Page) => {
  await page.goto(URLS.recording(FIRST_RECORDING.hash));
  await waitForPageReady(page);
  const { rows } = await pool.query("SELECT id FROM audit_log WHERE resource_id = $1 LIMIT 1", [FIRST_RECORDING.hash]);
  return detail ? `/admin/audit/${rows[0].id}` : "/admin/audit";
};

/** A started transcript check, seen by somebody whose presence no other test looks for. */
const correction = async (page: Page) => {
  await openWorkspace(page);
  await loginAs(page, "catalog_admin");
  await acceptConsent(page);
  return correctionPath;
};

/** By the folder of its page.tsx. A string says why a page is left out. */
const PAGES: Record<string, Visit[] | string> = {
  "(app)": "redirects",
  "(app)/[...notFound]": [{ to: "/no-such-page" }],
  "(app)/admin": [{ to: "/admin" }],
  "(app)/admin/audit": [{ to: audit(false) }],
  "(app)/admin/audit/[id]": [{ to: audit(true) }],
  "(app)/admin/catalogs": "redirects",
  "(app)/admin/client-errors": [{ to: "/admin/client-errors" }],
  "(app)/admin/corrections": [{ to: "/admin/corrections" }],
  "(app)/admin/ingest": [{ to: "/admin/ingest" }],
  "(app)/admin/mcp": [{ to: "/admin/mcp" }],
  "(app)/admin/people": [{ to: "/admin/people" }, { to: "/admin/people", as: "host" }],
  "(app)/admin/transcript-order": [{ to: "/admin/transcript-order" }],
  "(app)/admin/users": [{ to: "/admin/users" }],
  "(app)/admin/users/[id]": [{ to: async () => `/admin/users/${await getUserIdByEmail(ROLE_EMAILS.superadmin)}` }],
  "(app)/admin/web-updates": [{ to: "/admin/web-updates" }],
  "(app)/auth/blocked": [{ to: "/auth/blocked", as: "blocked" }],
  "(app)/auth/complete": "passes on to the next page",
  "(app)/auth/mcp-consent": "MCP is off in the test stack",
  "(app)/auth/mcp-signin": "MCP is off in the test stack",
  "(app)/auth/no-access": [{ to: "/auth/no-access", as: "noaccess" }],
  "(app)/auth/pending": [{ to: "/auth/pending", as: "pending" }],
  "(app)/auth/signin": [{ to: "/auth/signin", as: null }],
  "(app)/auth/unauthorized": [
    { to: "/auth/unauthorized?error=not_authorized:somebody.with.a.long.name@example.com", as: null },
  ],
  "(app)/bookmarks": [{ to: "/bookmarks" }],
  "(app)/catalog": "redirects",
  "(app)/catalog/[catalogId]": [{ to: URLS.catalog }, { to: URLS.catalogEvents }, { to: URLS.catalog, as: "listener" }],
  "(app)/catalog/[catalogId]/correction": [{ to: `${URLS.catalog}/correction` }],
  "(app)/catalog/[catalogId]/event/[eventId]": [{ to: event() }, { to: event(), as: "listener" }],
  "(app)/catalog/[catalogId]/event/[eventId]/artwork": [{ to: event("/artwork") }],
  "(app)/catalog/[catalogId]/event/[eventId]/edit": [{ to: event("/edit") }],
  "(app)/catalog/[catalogId]/event/[eventId]/sources": [{ to: event("/sources") }],
  "(app)/catalog/[catalogId]/events/unassigned": [{ to: `${URLS.catalog}/events/unassigned` }],
  "(app)/catalog/[catalogId]/recording/[hash]": [
    { to: URLS.recording(LONG_RECORDING.hash) },
    { to: URLS.recording(FIRST_RECORDING.hash), as: "reader" },
  ],
  "(app)/catalog/[catalogId]/recording/[hash]/correction": [
    { to: correction, as: "catalog_admin", shows: "correction-span-audio", lock: "correction" },
  ],
  "(app)/catalog/[catalogId]/recording/[hash]/edit": [{ to: URLS.recordingEdit(FIRST_RECORDING.hash) }],
  "(app)/catalog/[catalogId]/settings": [{ to: URLS.catalogSettings }],
  "(app)/catalog/[catalogId]/settings/metadata": "redirects",
  "(app)/catalog/[catalogId]/settings/metadata/albums": [{ to: `/catalog/${TEST_CATALOG_ID}/settings/metadata/albums` }],
  "(app)/catalog/[catalogId]/settings/metadata/locations": [{ to: `/catalog/${TEST_CATALOG_ID}/settings/metadata/locations` }],
  "(app)/catalog/[catalogId]/settings/metadata/recorders": [{ to: `/catalog/${TEST_CATALOG_ID}/settings/metadata/recorders` }],
  "(app)/settings": [{ to: "/settings" }],
  "(offline)/downloads": [{ to: "/downloads" }],
};

async function open(page: Page, url: string, locale: string): Promise<void> {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: test.info().project.use.baseURL! }]);
  await page.goto(url);
  await waitForPageReady(page);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0);
  // Not a redirect to somewhere else.
  expect(new URL(page.url()).pathname).toBe(new URL(url, page.url()).pathname);
}

async function axeProblems(page: Page, rule: "color-contrast" | "target-size"): Promise<string[]> {
  const { violations } = await new AxeBuilder({ page }).withRules(rule).analyze();
  return violations.flatMap(({ nodes }) =>
    nodes.map((node) => `${rule}: ${node.any[0]?.message ?? node.failureSummary} ${node.html.slice(0, 160)}`)
  );
}

test("every page of the app is in the list", () => {
  const app = path.join(__dirname, "../../src/app");
  const folders = (fs.readdirSync(app, { recursive: true }) as string[])
    .filter((file) => path.basename(file) === "page.tsx")
    .map((file) => path.dirname(file));
  expect(Object.keys(PAGES).sort()).toEqual(folders.sort());
});

for (const [folder, visits] of Object.entries(PAGES)) {
  if (typeof visits === "string") continue;
  visits.forEach(({ to, as = "superadmin", shows, lock = [] }, index) => {
    test(`${folder}${index ? ` (${index + 1})` : ""} is not broken`, { lock }, async ({ page }) => {
      test.setTimeout(90_000);
      if (as) await loginAs(page, as);
      const url = typeof to === "string" ? to : await to(page);
      for (const locale of ["en", "cs"]) {
        await page.emulateMedia({ colorScheme: "light" });
        await open(page, url, locale);
        if (shows && page.viewportSize()!.width >= 1024) await expect(page.getByTestId(shows)).toBeVisible();
        expect.soft(await findLayoutProblems(page), `${locale}: layout`).toEqual([]);
        expect.soft(await axeProblems(page, "target-size"), `${locale}: size of controls`).toEqual([]);
      }
      // The checks above scroll the transcript, which turns following off, and its
      // button fades to its other colours. Measure final colours only.
      await page.addStyleTag({ content: "*, ::before, ::after { transition: none !important; }" });
      // Colours do not depend on the language.
      expect.soft(await axeProblems(page, "color-contrast"), "light: contrast").toEqual([]);
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      expect.soft(await axeProblems(page, "color-contrast"), "dark: contrast").toEqual([]);
    });
  });
}
