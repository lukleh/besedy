import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "@playwright/test";
import { LONG_RECORDING, URLS } from "../e2e/helpers/fixtures";
import { openCuttableServer } from "../e2e/helpers/offline";

/**
 * Playwright cannot drive Safari on iOS, so each test here runs one test of
 * iphone/DeviceChecks.swift, which touches the screen through Apple's XCUITest.
 */

// The command line tools alone have no Simulator.
process.env.DEVELOPER_DIR ??= "/Applications/Xcode.app/Contents/Developer";

let build: string;
let simulator: string;

/** The booted iPhone, else the first one there is. */
function findSimulator(): string {
  const { devices } = JSON.parse(
    execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], { encoding: "utf-8" })
  ) as { devices: Record<string, Array<{ udid: string; name: string; state: string }>> };
  const phones = Object.values(devices)
    .flat()
    .filter((device) => device.name.includes("iPhone"));
  const phone = phones.find((device) => device.state === "Booted") ?? phones[0];
  if (!phone) throw new Error("No iPhone simulator: add one in Xcode");
  return phone.udid;
}

async function runOnPhone(name: string, address: string, screenPath: string) {
  try {
    // Not the Sync variant: it would also stop the server that can be cut.
    await promisify(execFile)(
      "xcodebuild",
      [
        "test-without-building",
        "-xctestrun",
        path.join(build, "DeviceChecks.xctestrun"),
        "-destination",
        `id=${simulator}`,
        "-derivedDataPath",
        path.join(build, "results"),
        `-only-testing:DeviceChecks/DeviceChecks/${name}`,
      ],
      {
        maxBuffer: 64 * 1024 * 1024,
        // xcodebuild hands TEST_RUNNER_ variables to the test without the prefix.
        env: {
          ...process.env,
          TEST_RUNNER_SIGN_IN_URL: test.info().project.use.baseURL + URLS.signIn,
          TEST_RUNNER_PAGE_URL: address + screenPath,
        },
      }
    );
  } catch (error) {
    // xcodebuild names a failure before the test starts only on stderr.
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    const output = [stdout, stderr].filter(Boolean).join("\n");
    const reasons = output.split("\n").filter((line) => line.includes(" error: "));
    throw new Error(reasons.join("\n") || output.slice(-3000));
  }
}

test.beforeAll(() => {
  build = mkdtempSync(path.join(tmpdir(), "besedy-device-checks-"));
  execFileSync("bash", [path.join(__dirname, "iphone/build.sh"), build], { stdio: "pipe" });
  simulator = findSimulator();
  execFileSync("xcrun", ["simctl", "bootstatus", simulator, "-b"], { stdio: "pipe" });
});

test.afterAll(() => rmSync(build, { recursive: true, force: true }));

test("the timeline goes where the finger lifts", async ({ baseURL }) => {
  await runOnPhone("testTimeline", baseURL!, `${URLS.recording(LONG_RECORDING.hash)}?seek=0`);
});

test("a tap outside a menu or a dialog only closes it", async ({ baseURL }) => {
  await runOnPhone("testTapOutside", baseURL!, URLS.catalogSettings);
});

test("a downloaded recording plays without the server", async ({ baseURL }) => {
  const server = await openCuttableServer(baseURL!);
  const recording = URLS.recording(LONG_RECORDING.hash);
  try {
    await runOnPhone("testDownload", server.url, recording);
  } finally {
    await server.cut();
  }
  await runOnPhone("testPlay", server.url, recording);
});
