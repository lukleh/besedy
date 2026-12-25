import { defineConfig } from "@playwright/test";
import { resolveBesedyWebStateDir } from "./src/lib/runtime-paths";

/**
 * The checks that need a phone's own browser and real touches, on an Android
 * emulator and an iOS Simulator. Run them by hand on a Mac with
 * `just device-check` (see TESTING.md); CI runs the regular suite only.
 */
export default defineConfig({
  testDir: "./tests/devices",
  timeout: 180_000,
  expect: { timeout: 20_000 },
  // One phone of each kind, each with one browser; the two run side by side.
  workers: 2,
  reporter: "list",
  outputDir: resolveBesedyWebStateDir("test-output", "devices"),
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || "http://localhost:3002",
  },
  projects: [
    { name: "Android", testMatch: "android.spec.ts" },
    { name: "iPhone", testMatch: "iphone.spec.ts" },
  ],
});
