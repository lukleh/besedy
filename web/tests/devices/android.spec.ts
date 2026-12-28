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
    const { execFileSync } = await import("node:child_process");
    execFileSync("adb", ["-s", this.device.serial(), "reverse", `tcp:${port}`, `tcp:${port}`]);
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
