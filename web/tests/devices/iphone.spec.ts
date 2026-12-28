import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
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

async function runOnPhone(
  name: string,
  address: string,
  screenPath: string,
  variables: Record<string, string> = {}
) {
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
          ...variables,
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

/**
 * A second address for the test server whose pages also say whether their audio
 * is muted. The phone test sees only the screen, and the mute button would look
 * the same if nothing had been silenced.
 */
async function openServerShowingMute(serverUrl: string) {
  const { hostname, port } = new URL(serverUrl);
  const script = `<script>
    const label = document.createElement("div");
    label.style = "position:fixed;top:40%;left:0;z-index:9999;pointer-events:none";
    setInterval(() => {
      const audio = document.querySelector("audio");
      if (!label.isConnected) document.body.append(label);
      label.textContent = "audio.muted is " + audio?.muted;
    }, 200);
  </script>`;
  const server = http.createServer((request, response) => {
    const headers = { ...request.headers, "accept-encoding": "identity" };
    const forward = (answer: IncomingMessage) => {
      const answerHeaders = { ...answer.headers };
      if (!answerHeaders["content-type"]?.startsWith("text/html")) {
        response.writeHead(answer.statusCode!, answerHeaders);
        answer.pipe(response);
        return;
      }
      // The policy allows only the app's own scripts.
      delete answerHeaders["content-security-policy"];
      delete answerHeaders["content-length"];
      response.writeHead(answer.statusCode!, answerHeaders);
      answer.pipe(response, { end: false });
      answer.on("end", () => response.end(script));
    };
    const upstream = http.request(
      { hostname, port, path: request.url, method: request.method, headers },
      forward
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/**
 * An address that ends the media process of the phone's Safari, as iOS does when
 * it needs the memory. The simulator's programs are processes of this Mac, all
 * started by the simulator's own launchd.
 */
async function openMediaProcessKiller() {
  const find = (...args: string[]) =>
    execFileSync("pgrep", args, { encoding: "utf-8" }).trim().split("\n");
  const server = http.createServer((_request, response) => {
    try {
      const [launchd] = find("-f", `launchd_sim.*${simulator}`);
      for (const pid of find("-P", launchd, "-f", "com.apple.WebKit.GPU")) {
        process.kill(Number(pid), "SIGKILL");
      }
      response.end();
    } catch (error) {
      // pgrep fails when nothing matches; the phone test then fails as well.
      response.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    close: () => server.close(),
  };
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

test("mute silences the audio", async ({ baseURL }) => {
  const server = await openServerShowingMute(baseURL!);
  try {
    await runOnPhone("testMute", server.url, URLS.recording(LONG_RECORDING.hash));
  } finally {
    server.close();
  }
});

test("the player keeps its place when iOS ends the media process", async ({ baseURL }) => {
  const killer = await openMediaProcessKiller();
  try {
    await runOnPhone(
      "testMediaProcessLoss",
      baseURL!,
      `${URLS.recording(LONG_RECORDING.hash)}?seek=300`,
      { TEST_RUNNER_KILL_URL: killer.url }
    );
  } finally {
    killer.close();
  }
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
