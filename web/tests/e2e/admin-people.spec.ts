/**
 * The people page inside the administration: how a host gets there and what
 * stays closed to them, and what a system administrator does with accounts.
 */
import {
  createUser,
  deleteUser,
  getUserIdByEmail,
  loginAs,
  loginAsEmail,
  pool,
  purgeInvitedUser,
  signInWithMockOAuth,
  ROLE_EMAILS,
} from "./helpers/auth";
import { expect, test } from "./helpers/base-test";
import { URLS } from "./helpers/fixtures";
import { waitForPageReady } from "./helpers/navigation";
import { addPerson, findPerson } from "./helpers/people";

test.describe("People page for a host", () => {
  test("a host gets there from any page and sees no other administration", async ({ page }) => {
    await loginAs(page, "host");
    await page.goto(URLS.catalog);
    await waitForPageReady(page);
    // Wide screens have the link in the header, phones in the user menu.
    const inHeader = page.getByTestId("header-sprava");
    await expect(inHeader).toBeAttached();
    if (await inHeader.isVisible()) {
      await inHeader.click();
    } else {
      await page.getByTestId("user-menu-trigger").filter({ visible: true }).click();
      await page.getByRole("dialog").getByRole("link", { name: "Admin" }).click();
    }
    await expect(page).toHaveURL(/\/admin\/people/);
    await expect(page.getByRole("heading", { level: 1, name: "People" })).toBeVisible();
    await expect(page.locator('a[href="/admin"], a[href="/admin/audit"]')).toHaveCount(0);

    await page.getByTestId("header-back").click();
    await expect(page).toHaveURL(new RegExp(URLS.catalog));
  });

  test("other pages and the old address lead a host to the people page", async ({ page }) => {
    await loginAs(page, "host");
    for (const address of ["/admin", URLS.oldAdminUsers, "/admin/audit", "/admin/lookups", URLS.oldCatalogSettings]) {
      await page.goto(address);
      await expect(page).toHaveURL(/\/admin\/people$/);
    }
    for (const api of ["users", "audit", "client-errors", "mcp-usage", "corrections"]) {
      expect((await page.request.get(`/api/admin/${api}`)).status()).toBe(403);
    }
  });

  test("a host who is signed out comes back to the people page", async ({ page }) => {
    await page.goto(URLS.people);
    await expect(page).toHaveURL(/\/auth\/signin/);
    await signInWithMockOAuth(page, ROLE_EMAILS.host);
    await expect(page).toHaveURL(/\/admin\/people$/);
    await expect(page.getByTestId("people-list")).toBeVisible();
  });
});

test("a host neither asks for accounts nor sees anybody without access", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (request) => asked.push(new URL(request.url()).pathname));
  await loginAs(page, "host");
  await page.goto(URLS.people);
  await page.getByRole("textbox", { name: "Search by name or email" }).fill(ROLE_EMAILS.noaccess);
  await expect(page.getByText("Nobody here.")).toBeVisible();
  expect(asked.filter((path) => path.startsWith("/api/admin"))).toEqual([]);
});

test.describe("Accounts in the people list", () => {
  test("an administrator finds a person without access, also from the old address", async ({ page }) => {
    await loginAs(page, "admin");
    const id = await getUserIdByEmail(ROLE_EMAILS.noaccess);
    for (const address of [URLS.oldAdminUsers, `${URLS.oldAdminUsers}/${id}`]) {
      await page.goto(address);
      await expect(page).toHaveURL(/\/admin\/people$/);
    }
    await expect(await findPerson(page, ROLE_EMAILS.noaccess)).toContainText("No access");
  });

  test("an administrator renames themselves and a person without access", async ({ page }) => {
    const [own, removed] = [await createUser("reader"), await createUser("reader")];
    try {
      await pool.query("UPDATE users SET is_admin = true WHERE email = $1", [own]);
      await loginAsEmail(page, own);
      await page.goto(URLS.people);
      const dialog = page.getByRole("dialog");

      const ownRow = await findPerson(page, own);
      await ownRow.click();
      await expect(dialog).toContainText("You cannot change your own access.");
      await dialog.getByLabel("Display name").fill("Own New Name");
      await dialog.getByRole("button", { name: "Save name" }).click();
      await expect(ownRow).toContainText("Own New Name");

      const row = await findPerson(page, removed);
      await row.click();
      await dialog.getByRole("button", { name: "Remove access" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Remove access" }).click();
      await expect(row).toContainText("Access removed");
      await row.click();
      await dialog.getByLabel("Display name").fill("Removed New Name");
      await dialog.getByLabel("Display name").press("Enter");
      await expect(row).toContainText("Removed New Name");
      await expect(row).toContainText("Access removed");
    } finally {
      await deleteUser(own);
      await deleteUser(removed);
    }
  });

  test("an administrator cannot rename the superadmin", async ({ page }) => {
    await loginAs(page, "admin");
    await page.goto(URLS.people);
    await (await findPerson(page, ROLE_EMAILS.superadmin)).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("The main Besedy administrator can open everything.");
    await expect(dialog.getByLabel("Display name")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  test("an administrator activates an account", async ({ page, browser }) => {
    const email = await createUser("reader");
    const personContext = await browser.newContext();
    try {
      await pool.query("UPDATE users SET status = 'PENDING' WHERE email = $1", [email]);
      const person = await personContext.newPage();
      await loginAsEmail(person, email);
      expect((await person.request.get("/api/archive")).status()).toBe(401);

      await loginAs(page, "admin");
      await page.goto(URLS.people);
      const row = await findPerson(page, email);
      await expect(row).toContainText("Account not active");
      await row.click();
      await page.getByRole("dialog").getByRole("button", { name: "Activate account" }).click();
      await expect(row).not.toContainText("Account not active");
      // An account that is not active is signed out, so the person signs in again.
      await loginAsEmail(person, email);
      expect((await person.request.get("/api/archive")).status()).toBe(200);
    } finally {
      await personContext.close();
      await deleteUser(email);
    }
  });

  test("only an administrator adds again somebody whom an administrator removed", async ({ page, browser }) => {
    const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-removed@example.com`;
    const hostContext = await browser.newContext();
    try {
      await loginAs(page, "admin");
      await page.goto(URLS.people);
      await addPerson(page, email, /^Reader/);
      await (await findPerson(page, email)).click();
      await page.getByRole("dialog").getByRole("button", { name: "Remove access" }).click();
      const question = page.getByRole("alertdialog");
      await expect(question).toContainText("Only an administrator will be able to add");
      await question.getByRole("button", { name: "Remove access" }).click();
      await expect(page.getByText("Nobody here.")).toBeVisible();

      const host = await hostContext.newPage();
      await loginAs(host, "host");
      await host.goto(URLS.people);
      await host.getByRole("button", { name: "Add person" }).click();
      const dialog = host.getByRole("dialog", { name: "Add person" });
      await dialog.getByLabel("Email").fill(email);
      await dialog.getByRole("button", { name: "Add", exact: true }).click();
      await expect(dialog).toContainText("Only an administrator can add this person.");

      await addPerson(page, email, /^Listener/);
      await expect(await findPerson(page, email)).toContainText("Not signed in yet");
    } finally {
      await hostContext.close();
      await purgeInvitedUser(email);
    }
  });

  test("an administrator blocks, unblocks, deletes and adds a person again", async ({ page, browser }) => {
    const email = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-account@example.com`;
    const personContext = await browser.newContext();
    try {
      await loginAs(page, "admin");
      await page.goto(URLS.people);
      await addPerson(page, email, /^Reader/);
      const person = await personContext.newPage();
      await person.goto(URLS.catalog);
      await signInWithMockOAuth(person, email);
      await expect(person).toHaveURL(URLS.catalog);

      await page.reload();
      const row = await findPerson(page, email);
      const dialog = page.getByRole("dialog");
      const question = page.getByRole("alertdialog");

      await row.click();
      await dialog.getByRole("button", { name: "Block account" }).click();
      await question.getByRole("button", { name: "Block account" }).click();
      await expect(row).toContainText("Account blocked");
      expect((await person.request.get("/api/archive")).status()).toBe(401);

      await row.click();
      await dialog.getByRole("button", { name: "Unblock account" }).click();
      await expect(row).not.toContainText("Account blocked");

      await row.click();
      await dialog.getByRole("button", { name: "Delete account" }).click();
      await question.getByRole("button", { name: "Delete account" }).click();
      await expect(page.getByText("Nobody here.")).toBeVisible();

      // The address is free again, and the person can sign in with it.
      await addPerson(page, email, /^Listener/);
      await expect(row).toContainText("Not signed in yet");
      await person.goto(URLS.catalog);
      await signInWithMockOAuth(person, email);
      await expect(person).toHaveURL(URLS.catalog);
    } finally {
      await personContext.close();
      await purgeInvitedUser(email);
    }
  });
});
