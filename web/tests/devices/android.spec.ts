import { execFileSync } from "node:child_process";
import {
  _android as android,
  expect,
  test as base,
  type AndroidDevice,
  type Locator,
  type Page,
} from "@playwright/test";
import { LONG_RECORDING, URLS } from "../e2e/helpers/fixtures";
import {
  dragPlaybackTo,
  expectPlaybackAdvances,
  playbackPosition,
  waitForPageReady,
} from "../e2e/helpers/navigation";
import {
  downloadButton,
  openCuttableServer,
  waitForDownloadsShell,
  waitForServiceWorker,
} from "../e2e/helpers/offline";

/** Chrome on the running emulator, signed in, and Android's own touches. */
class Phone {
  constructor(
    readonly device: AndroidDevice,
    readonly page: Page
  ) {}

  shell(command: string) {
    return this.device.shell(command);
  }

  /** A point of the page in the screen's pixels, for `input`. */
  async point(x: number, y: number): Promise<string> {
    const { scale, top } = await this.page.evaluate(() => ({
      scale: devicePixelRatio,
      top: outerHeight - innerHeight,
    }));
    return `${Math.round(x * scale)} ${Math.round((y + top) * scale)}`;
  }

  async tapAt(x: number, y: number) {
    await this.shell(`input tap ${await this.point(x, y)}`);
  }

  async tap(target: Locator) {
    const box = await target.boundingBox();
    if (!box) throw new Error("Nothing to tap");
    await this.tapAt(box.x + box.width / 2, box.y + box.height / 2);
  }

  /** `reverse` makes a port of this computer the phone's own localhost. */
  async reach(url: string) {
    const { port } = new URL(url);
    this.adb("reverse", `tcp:${port}`, `tcp:${port}`);
  }

  adb(...args: string[]): string {
    return execFileSync("adb", ["-s", this.device.serial(), ...args], { encoding: "utf-8" });
  }
}

const test = base.extend<object, { phone: Phone }>({
  phone: [
    async ({}, use, workerInfo) => {
      const [device] = await android.devices();
      if (!device) throw new Error("No Android device: start an emulator first");
      const baseURL = workerInfo.project.use.baseURL!;
      await device.shell("am force-stop com.android.chrome");
      const context = await device.launchBrowser({ baseURL });
      const phone = new Phone(device, context.pages()[0] ?? (await context.newPage()));
      await phone.reach(baseURL);
      await context.clearCookies();
      await phone.page.goto(URLS.signIn);
      await phone.page.getByRole("button", { name: "Sign in with Mock OAuth" }).click();
      // Typing an address would open the keyboard, which moves the page.
      await phone.page.getByRole("button", { name: "Admin", exact: true }).click();
      await phone.page.waitForURL(/\/(catalog|admin)/);
      await use(phone);
      await context.close();
      await device.close();
    },
    { scope: "worker" },
  ],
});

// The whole screen: a system message over the page explains a lost touch.
test.afterEach(async ({ phone }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  await phone.device.screenshot({ path: testInfo.outputPath("screen.png") });
});

test("the timeline goes where the finger lifts, and nowhere when Android takes the touch", async ({
  phone,
}) => {
  const { page } = phone;
  await page.goto(`${URLS.recording(LONG_RECORDING.hash)}?seek=0`);
  const thumb = page.getByRole("slider", { name: "Playback progress" });
  const slider = page.locator("[data-slot='slider']").filter({ has: thumb });
  await expect(thumb).toHaveAttribute("aria-valuenow", "0");
  await waitForPageReady(page);

  /** Drag to a fraction of the recording; returns the time shown under the finger. */
  const drag = async (fraction: number, end: "UP" | "CANCEL") => {
    const from = (await thumb.boundingBox())!;
    const track = (await slider.boundingBox())!;
    const y = track.y + track.height / 2;
    const start = from.x + from.width / 2;
    const target = track.x + track.width * fraction;
    const moves = await Promise.all(
      [0.25, 0.5, 0.75, 1].map((part) => phone.point(start + (target - start) * part, y))
    );
    await phone.shell(
      [
        `input motionevent DOWN ${await phone.point(start, y)}`,
        ...moves.map((move) => `input motionevent MOVE ${move}`),
      ].join("; ")
    );
    const shown = async () => Number(await thumb.getAttribute("aria-valuenow"));
    try {
      await expect.poll(async () => Math.abs((await shown()) / 600 - fraction)).toBeLessThan(0.05);
      return await shown();
    } finally {
      await phone.shell(`input motionevent ${end} ${moves[3]}`);
    }
  };

  for (const fraction of [0.7, 0.25]) {
    const shown = await drag(fraction, "UP");
    await expect
      .poll(async () => Math.abs(((await playbackPosition(page)) ?? Infinity) - shown))
      .toBeLessThan(2);
  }

  const before = await playbackPosition(page);
  await drag(0.9, "CANCEL");
  await page.waitForTimeout(1000);
  expect(await playbackPosition(page)).toBe(before);
  await expect(thumb).toHaveAttribute("aria-valuenow", String(before));
});

test("a tap outside a menu or a dialog only closes it", async ({ phone }) => {
  const { page } = phone;
  await page.goto(URLS.catalogSettings);
  // Its panel is short, so the page stays visible around it.
  const person = page.getByRole("button", { name: /catalog-admin@besedy\.test/ });
  const menu = page.getByTestId("user-menu-trigger").filter({ visible: true });
  for (const opener of [menu, person]) {
    await expect(opener).toBeVisible();
    await phone.tap(opener);
    const panel = page.locator("[role=dialog], [role=menu]").filter({ visible: true });
    await expect(panel).toBeVisible();
    // The opening animation moves the panel.
    await page.waitForTimeout(800);
    const box = (await panel.boundingBox())!;
    const height = await page.evaluate(() => innerHeight);
    const y = box.y > 40 ? box.y / 2 : (box.y + box.height + height) / 2;
    await phone.tapAt(box.x + box.width / 2, y);
    await expect(panel).toHaveCount(0);
    await page.waitForTimeout(500);
    await expect(page).toHaveURL(URLS.catalogSettings);
    await expect(page.locator("[role=dialog], [role=menu]").filter({ visible: true })).toHaveCount(0);
  }
});

test("a downloaded recording plays without the server, also with the screen off", async ({
  phone,
  baseURL,
}) => {
  const { page } = phone;
  const server = await openCuttableServer(baseURL!);
  const recording = server.url + URLS.recording(LONG_RECORDING.hash);
  try {
    await phone.reach(server.url);
    await page.goto(recording);
    await waitForServiceWorker(page);
    await phone.tap(downloadButton(page));
    await expect(downloadButton(page)).toHaveAttribute("data-status", "complete", {
      timeout: 60_000,
    });
    await waitForDownloadsShell(page);
  } finally {
    await server.cut();
  }

  await page.goto(recording);
  const play = page.getByTestId("audio-play-button");
  await expect(play).toBeEnabled();
  await phone.tap(play);
  await expectPlaybackAdvances(page);
  await phone.shell("input keyevent SLEEP");
  try {
    // Not document.visibilityState, which Playwright keeps at "visible".
    await expect
      .poll(async () => String(await phone.shell("dumpsys power")))
      .toMatch(/mWakefulness=(Asleep|Dozing)/);
    await expectPlaybackAdvances(page);
  } finally {
    await phone.shell("input keyevent WAKEUP; wm dismiss-keyguard");
  }
});

interface PlayerState {
  time: number;
  shown: number;
  paused: boolean;
}

/**
 * Chrome through its own debugging socket. Playwright keeps a page it drives
 * "visible", also while Chrome is in the background, and does not survive the
 * end of Chrome, so leaving the app has to be checked without it.
 */
class PlainChrome {
  private readonly tools: string;
  // Tells the page from the tabs of earlier runs.
  private readonly mark = `#check-${Date.now()}`;

  constructor(readonly phone: Phone) {
    const socket = "localabstract:chrome_devtools_remote";
    const port = phone.adb("forward", "tcp:0", socket).trim();
    this.tools = `http://127.0.0.1:${port}`;
  }

  close() {
    this.phone.adb("forward", "--remove", `tcp:${new URL(this.tools).port}`);
  }

  /** Without an address, back to where Chrome was. */
  async open(address?: string) {
    const view = address ? `-a android.intent.action.VIEW -d "${address}${this.mark}"` : "";
    await this.phone.shell(
      `am start -n com.android.chrome/com.google.android.apps.chrome.Main ${view}`
    );
  }

  /** Undefined while Chrome or the page is not there. */
  async evaluate<T>(expression: string): Promise<T | undefined> {
    const answer = await fetch(`${this.tools}/json`).catch(() => null);
    const targets = ((await answer?.json()) ?? []) as { url: string; webSocketDebuggerUrl: string }[];
    const target = targets.find(({ url }) => url.endsWith(this.mark));
    if (!target) return undefined;
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    try {
      return await new Promise<T | undefined>((resolve) => {
        const params = { expression, returnByValue: true, userGesture: true };
        socket.onopen = () =>
          socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params }));
        socket.onmessage = ({ data }) => resolve(JSON.parse(String(data)).result?.result?.value);
        socket.onerror = () => resolve(undefined);
        setTimeout(resolve, 5_000, undefined);
      });
    } finally {
      socket.close();
    }
  }

  async expectVisibility(state: DocumentVisibilityState) {
    await expect.poll(() => this.evaluate("document.visibilityState")).toBe(state);
  }

  async pressPlay() {
    await this.evaluate(`document.querySelector("[data-testid=audio-play-button]").click()`);
  }

  /** What the audio and the timeline say, once both are there. */
  async player(): Promise<PlayerState> {
    let state: PlayerState | undefined;
    const read = `(() => {
      const audio = document.querySelector("audio");
      const thumb = document.querySelector("[role=slider][aria-label='Playback progress']");
      if (!thumb || !(audio?.readyState > 0)) return undefined;
      const shown = Number(thumb.getAttribute("aria-valuenow"));
      return { time: audio.currentTime, shown, paused: audio.paused };
    })()`;
    await expect.poll(async () => (state = await this.evaluate<PlayerState>(read))).toBeTruthy();
    return state!;
  }
}

// Keep this test last: it ends the Chrome that the others share.
test("the player keeps its place when the listener leaves and when Android ends Chrome", async ({
  phone,
  baseURL,
}) => {
  const { page } = phone;
  const recording = baseURL + URLS.recording(LONG_RECORDING.hash);
  await page.goto(recording);
  await waitForPageReady(page);
  await dragPlaybackTo(page, 0.5);
  const play = page.getByTestId("audio-play-button");
  await phone.tap(play);
  await expectPlaybackAdvances(page);
  await phone.tap(play);
  await expect(play).toHaveAttribute("aria-label", "Play");
  const stoppedAt = (await playbackPosition(page))!;
  // Chrome writes the sign-in to the phone's storage when it is left.
  await phone.shell("input keyevent HOME; sleep 3");
  await page.context().close();

  const chrome = new PlainChrome(phone);
  /** Leave for a few seconds; `meanwhile` runs while Chrome is in the background. */
  const leaveAndReturn = async (meanwhile?: () => Promise<void>) => {
    await phone.shell("input keyevent HOME");
    await chrome.expectVisibility("hidden");
    await phone.shell("sleep 3");
    await meanwhile?.();
    await chrome.open();
    await chrome.expectVisibility("visible");
    // The page acts on its return only now.
    await phone.shell("sleep 1");
  };
  const expectPausedAt = async (position: number) => {
    const { time, shown, paused } = await chrome.player();
    expect(Math.abs(time - position), `at ${time} s instead of ${position} s`).toBeLessThan(2);
    expect(Math.abs(shown - time), `shows ${shown} s at ${time} s`).toBeLessThan(2);
    expect(paused).toBe(true);
  };

  // Skips Chrome's welcome screens, as Playwright does for its own start.
  const flags = "/data/local/tmp/chrome-command-line";
  await phone.shell(
    `echo "_ --disable-fre --no-default-browser-check" > ${flags}; am force-stop com.android.chrome`
  );
  try {
    await chrome.open(recording);
    await chrome.player();
    await phone.shell("sleep 2");
    await expectPausedAt(stoppedAt);
    await leaveAndReturn();
    await expectPausedAt(stoppedAt);

    // Playing goes on in the background.
    await chrome.pressPlay();
    await phone.shell("sleep 1");
    const before = await chrome.player();
    expect(before.paused).toBe(false);
    await leaveAndReturn();
    const after = await chrome.player();
    expect(after.paused).toBe(false);
    expect(after.time - before.time).toBeGreaterThan(3);
    await chrome.pressPlay();
    await phone.shell("sleep 1");
    const { time: later } = await chrome.player();
    await expectPausedAt(later);

    // As Android does when it needs the memory; it spares an app still in use.
    await leaveAndReturn(() =>
      expect
        .poll(async () =>
          String(await phone.shell("am kill com.android.chrome; pidof com.android.chrome"))
        )
        .toBe("")
    );
    await chrome.player();
    await phone.shell("sleep 2");
    await expectPausedAt(later);
    await chrome.pressPlay();
    await phone.shell("sleep 3");
    expect((await chrome.player()).time - later).toBeGreaterThan(1);
  } finally {
    chrome.close();
    await phone.shell(`rm -f ${flags}; am force-stop com.android.chrome`);
  }
});
