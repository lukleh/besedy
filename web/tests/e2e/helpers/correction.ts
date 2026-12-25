import { expect, type Page } from "@playwright/test";
import { loginAs } from "./auth";
import { TEST_AUDIO_FILES, TEST_CATALOG_ID } from "./fixtures";

export const correctionRecording = TEST_AUDIO_FILES.find((file) => file.shortHash === "ab00004dab")!;
export const correctionPath = `/catalog/${TEST_CATALOG_ID}/recording/${correctionRecording.hash}/correction`;
export const correctionApi = `/api/catalogs/${TEST_CATALOG_ID}/recordings/${correctionRecording.hash}/correction`;

export async function acceptConsent(page: Page) {
  const state = await (await page.request.get("/api/me/correction-consent")).json();
  if (!state.consent.accepted) {
    expect((await page.request.post("/api/me/correction-consent", {
      data: { termsVersion: state.consent.version },
    })).ok()).toBeTruthy();
  }
}

/** Sign in as a superadmin with the guide, the consent and the workspace in place. */
export async function openWorkspace(page: Page) {
  await loginAs(page, "superadmin");
  expect((await page.request.put(`/api/catalogs/${TEST_CATALOG_ID}/correction-guide`, {
    data: { body: "# Návod\n\nPište, co zaznělo." },
  })).ok()).toBeTruthy();
  await acceptConsent(page);
  if (!(await (await page.request.get(correctionApi)).json()).workspace) {
    expect((await page.request.post(correctionApi, { data: {} })).ok()).toBeTruthy();
  }
}
