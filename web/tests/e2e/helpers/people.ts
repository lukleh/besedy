import { expect, type Locator, type Page } from "@playwright/test";

/** Adds a person through the People section and closes the confirmation. */
export async function addPerson(page: Page, email: string, role: RegExp): Promise<void> {
  await page.getByRole("button", { name: "Add person" }).click();
  const dialog = page.getByRole("dialog", { name: "Add person" });
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByRole("radio", { name: role }).check();
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  const done = page.getByRole("dialog", { name: "Added" });
  await expect(done).toContainText(`Sign in with the account that uses ${email}.`);
  await done.getByRole("button", { name: "Done" }).click();
  await expect(done).toBeHidden();
}

/** The person's row. The list is long and shared, so it is searched first. */
export async function findPerson(page: Page, email: string): Promise<Locator> {
  await page.getByRole("textbox", { name: "Search by name or email" }).fill(email);
  return page.getByTestId("people-list").getByRole("button", { name: email });
}
