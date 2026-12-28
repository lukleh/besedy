import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../../messages/cs.json";
import type { CorrectionAdminOverview, OverviewItem } from "@/components/correction/correction-types";
import {
  CheckProgress,
  describeShare,
  findStalled,
  groupRecordings,
  STALLED_AFTER_DAYS,
} from "@/components/sprava/check-progress";
import { ApiError, fetchJson } from "@/lib/api/fetch-json";

const mocks = vi.hoisted(() => ({ canOpenCheck: true }));
vi.mock("@/lib/api/fetch-json", async (original) => ({
  ...(await original<typeof import("@/lib/api/fetch-json")>()),
  fetchJson: vi.fn(),
}));
vi.mock("@/components/correction/use-landscape-workspace", () => ({
  useLandscapeWorkspace: () => mocks.canOpenCheck,
}));

const CATALOG_ID = "20251225_120000";
const HOUR = 3600;
const now = Date.now();
const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();

type Seconds = Partial<NonNullable<OverviewItem["progress"]>["seconds"]>;
type Recording = OverviewItem["recording"];

const hashOf = (name: string) => name.padEnd(64, "0");

/** A check under way: whose event, how many seconds in each state, when touched last. */
function check(
  name: string,
  seconds: Seconds,
  { recording, days = 1, by = "Petr", ...rest }: Partial<Omit<OverviewItem, "recording">> & {
    recording?: Partial<Recording>;
    days?: number;
    by?: string | null;
  } = {}
): OverviewItem {
  const all = { done: 0, needs_second_approval: 0, needs_attention: 0, not_reviewed: 0, ...seconds };
  const totalSeconds = Object.values(all).reduce((sum, value) => sum + value, 0);
  return {
    work: "in_progress",
    reader: "unpublished",
    recording: {
      audioHash: hashOf(name),
      title: `Recording ${name}`,
      eventId: 1,
      eventTitle: null,
      locationName: "Praha",
      dateYear: 2026,
      dateMonth: 10,
      dateDay: 12,
      sessionOrdinal: 1,
      sessionCount: 1,
      durationSeconds: totalSeconds,
      ...recording,
    },
    workspaceId: `ws-${name}`,
    progress: { spanCount: 1, totalSeconds, counts: all, seconds: all },
    mine: { approved: 0, disapproved: 0, waitingOnOthers: 0, open: 0 },
    touchedByMe: false,
    lastActivity: { at: daysAgo(days), actorName: by },
    myLastActivityAt: null,
    contributorNames: [],
    present: [],
    changedSinceReaderPublication: 0,
    publication: { inFlight: null },
    ...rest,
  };
}

function notStarted(name: string, durationSeconds: number, recording: Partial<Recording>): OverviewItem {
  return {
    ...check(name, {}, { recording: { ...recording, durationSeconds } }),
    work: "not_started",
    workspaceId: null,
    progress: null,
    mine: null,
    lastActivity: null,
    publication: null,
  };
}

const PLZEN = { eventId: 2, locationName: "Plzeň", dateMonth: 9, dateDay: 21 };
const OLOMOUC = { eventId: 3, locationName: "Olomouc", dateMonth: 9, dateDay: 6 };
const BRNO = { eventId: 4, locationName: "Brno", dateMonth: 11, dateDay: 3 };

describe("groupRecordings", () => {
  it("joins the sessions of one day and place, and puts the newest event first", () => {
    const groups = groupRecordings([
      check("old", { done: 60 }, { recording: OLOMOUC, days: 1 }),
      check("a", { done: 60, not_reviewed: 60 }, { days: 9 }),
      notStarted("b", 180, { eventId: 7, sessionOrdinal: 2 }),
    ]);

    expect(groups.map((group) => group.items.length)).toEqual([2, 1]);
    expect(groups[0].seconds).toMatchObject({ done: 60, not_reviewed: 240 });
    expect(groups[0].lastActivityAt).toBe(daysAgo(9));
  });

  it("keeps recordings without an event apart", () => {
    const alone = { recording: { eventId: null } };
    expect(groupRecordings([check("a", { done: 1 }, alone), check("b", { done: 1 }, alone)])).toHaveLength(2);
  });

  it("keeps events apart when their day or place is not known", () => {
    const unknown = (eventId: number, more: Partial<Recording>) =>
      check(`e${eventId}`, { done: 1 }, { recording: { eventId, ...more } });
    expect(
      groupRecordings([
        unknown(21, { dateYear: null, dateMonth: null, dateDay: null }),
        unknown(22, { dateYear: null, dateMonth: null, dateDay: null }),
        unknown(23, { dateDay: null }),
        unknown(24, { dateDay: null }),
        unknown(25, { locationName: null }),
        unknown(26, { locationName: null }),
      ])
    ).toHaveLength(6);
  });
});

describe("describeShare", () => {
  it.each([
    [0, 400, "none"],
    [1, 400, "start"],
    [40, 400, "percent"],
    [96, 400, "quarter"],
    [200, 400, "half"],
    [267, 400, "twoThirds"],
    [399.9, 400, "percent"],
    [400, 400, "all"],
  ])("%d of %d is %s", (done, total, share) => {
    expect(describeShare(done, total).share).toBe(share);
  });

  it("does not round unfinished work up to a hundred", () => {
    expect(describeShare(399.9, 400).percent).toBe(99);
  });
});

it("a check stands still only while it is unfinished, from the given number of days", () => {
  const untouched = check("still", { not_reviewed: 60 }, { days: STALLED_AFTER_DAYS });
  const stalled = findStalled(
    [
      check("recent", { not_reviewed: 60 }, { days: STALLED_AFTER_DAYS - 1 }),
      check("finished", { done: 60 }, { days: 90, work: "done" }),
      untouched,
    ],
    now
  );
  expect(stalled.map(({ item }) => item)).toEqual([untouched]);
});

describe("CheckProgress", () => {
  beforeEach(() => {
    vi.mocked(fetchJson).mockReset();
    mocks.canOpenCheck = true;
  });

  const person = (name: string | null, waitingSeconds = 0) => ({
    name,
    lastActivityAt: daysAgo(1),
    waitingSeconds,
  });

  /** The numbers of the approved design. */
  function design(): CorrectionAdminOverview {
    return {
      catalogId: CATALOG_ID,
      workspaces: [
        check("praha", { done: 60 * HOUR, needs_second_approval: 18 * HOUR, not_reviewed: 540 }),
        check("plzen", { done: 36 * HOUR, needs_attention: 3 * HOUR, not_reviewed: HOUR }, { recording: PLZEN, days: 5 }),
        check("olomouc", { not_reviewed: 2 * HOUR }, { recording: OLOMOUC, days: 24 }),
        check("brno", { done: 300 }, { recording: BRNO, work: "done", reader: "current" }),
      ],
      // Two sessions of one day, and another day.
      notStarted: [
        notStarted("x1", 100 * HOUR, { eventId: 8, dateYear: 2025 }),
        notStarted("x2", 100 * HOUR, { eventId: 9, dateYear: 2025, sessionOrdinal: 2 }),
        notStarted("y", 80 * HOUR, { eventId: 10, dateYear: 2024 }),
      ],
      people: [
        {
          name: "Eva Malá",
          lastActivityAt: daysAgo(1),
          lastAudioHash: hashOf("praha"),
          approvedSeconds7d: 60,
          approvedSeconds30d: 4 * HOUR + 1200,
        },
        {
          name: null,
          lastActivityAt: daysAgo(40),
          lastAudioHash: hashOf("unknown"),
          approvedSeconds7d: 0,
          approvedSeconds30d: 0,
        },
      ],
      contributors: {
        "ws-praha": [person("Eva"), person("Petr", 18 * HOUR)],
        "ws-plzen": [person("Eva")],
        "ws-olomouc": [person("Petr")],
      },
      disputes: {
        total: 3,
        items: [
          {
            audioHash: hashOf("plzen"),
            spanId: "span-1",
            startSeconds: 842,
            since: daysAgo(9),
            objectorNames: ["Jana"],
          },
        ],
      },
    };
  }

  function show() {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <NextIntlClientProvider locale="cs" messages={messages} timeZone="Europe/Prague">
          <CheckProgress catalogId={CATALOG_ID} />
        </NextIntlClientProvider>
      </QueryClientProvider>
    );
  }

  async function open(data: CorrectionAdminOverview) {
    vi.mocked(fetchJson).mockResolvedValue(data);
    show();
    await screen.findByText("Čeká na někoho");
  }

  it("says how much is done, recordings nobody started included", async () => {
    await open(design());

    const summary = screen.getByTestId("check-progress-summary");
    expect(summary).toHaveTextContent("Hotová je čtvrtina. 96 z 400 hodin nahrávek má zkontrolovaný přepis.");
    expect(
      within(summary).getByRole("img", {
        name: "Hotovo 96 h, čeká na druhé čtení 18 h, sporné 3 h, nezkontrolováno 283 h",
      })
    ).toBeInTheDocument();
  });

  it("does not call the work finished because of rounding", async () => {
    const data = design();
    data.workspaces = [check("almost", { done: 358_900, needs_second_approval: 1_700 })];
    data.notStarted = [];
    data.disputes = { total: 0, items: [] };
    await open(data);

    const summary = screen.getByTestId("check-progress-summary");
    expect(summary).toHaveTextContent("Hotovo je 99 %. 99 h 42 min z 100 h 10 min nahrávek má zkontrolovaný přepis.");
    expect(within(screen.getByTestId("check-progress-event")).getByRole("img")).toHaveAccessibleName(
      /^Hotovo 99 %, čeká na druhé čtení 1 %/
    );
  });

  it("says what waits for somebody and opens the list in place", async () => {
    await open(design());

    const [second, disputes, stalled] = screen.getAllByTestId("check-progress-waiting");
    expect(second).toHaveTextContent("Druhé čtení: 18 hodin");
    expect(second).toHaveTextContent("Nejvíc Praha 12. 10. 2026, první čtení: Petr");
    expect(disputes).toHaveTextContent("3 sporná místa");
    expect(disputes).toHaveTextContent("Nejstarší před 9 dny, Plzeň 21. 9. 2026");
    expect(stalled).toHaveTextContent("Olomouc 6. 9. 2026 stojí 24 dní");
    expect(stalled).toHaveTextContent("Poslední práce: Petr");
    expect(within(stalled).getByRole("link", { name: "Otevřít" })).toHaveAttribute(
      "href",
      `/catalog/${CATALOG_ID}/recording/${hashOf("olomouc")}/correction`
    );

    expect(within(disputes).queryByRole("link")).toBeNull();
    await userEvent.click(within(disputes).getByRole("button", { name: "Zobrazit" }));
    expect(within(disputes).getByRole("link", { name: /14:02/ })).toHaveAttribute(
      "href",
      `/catalog/${CATALOG_ID}/recording/${hashOf("plzen")}/correction?segment=span-1`
    );
    expect(disputes).toHaveTextContent("a 2 další");
    await userEvent.click(within(disputes).getByRole("button", { name: "Skrýt" }));
    expect(within(disputes).queryByRole("link")).toBeNull();
  });

  it("leads to the recording where a check cannot be opened", async () => {
    mocks.canOpenCheck = false;
    await open(design());
    expect(screen.getByRole("link", { name: "Otevřít" })).toHaveAttribute(
      "href",
      `/catalog/${CATALOG_ID}/recording/${hashOf("olomouc")}`
    );
  });

  it("puts several checks that stand still into one line, the longest first", async () => {
    const data = design();
    data.workspaces[1].lastActivity!.at = daysAgo(30);
    await open(data);

    const stalled = screen.getAllByTestId("check-progress-waiting")[2];
    expect(stalled).toHaveTextContent("2 nahrávky stojí aspoň 14 dní");
    expect(stalled).toHaveTextContent("Nejdéle Plzeň 21. 9. 2026, 30 dní");
    await userEvent.click(within(stalled).getByRole("button", { name: "Zobrazit" }));
    expect(within(stalled).getAllByRole("link")).toHaveLength(2);
  });

  it("lists the events under way and counts the events nobody started", async () => {
    await open(design());

    const events = screen.getAllByTestId("check-progress-event");
    // Brno is finished and published, so nobody has anything left to do there.
    expect(events.map((row) => within(row).getByRole("rowheader").textContent)).toEqual([
      expect.stringContaining("Praha 12. 10. 2026"),
      expect.stringContaining("Plzeň 21. 9. 2026"),
      expect.stringContaining("Olomouc 6. 9. 2026"),
    ]);
    expect(events[0]).toHaveTextContent("9 min");
    expect(events[0]).toHaveTextContent("Eva, Petr");
    expect(events[0]).toHaveTextContent("včera");
    expect(screen.getByText("Další 2 události zatím nikdo nezačal.")).toBeInTheDocument();
  });

  it("does not take a check that was only prepared for work", async () => {
    const data = design();
    const prepared = check("prepared", { not_reviewed: 50 * HOUR }, { recording: { eventId: 11, dateYear: 2023 } });
    data.workspaces.push({ ...prepared, lastActivity: null });
    await open(data);

    expect(screen.getAllByTestId("check-progress-event")).toHaveLength(3);
    expect(screen.getByText("Další 3 události zatím nikdo nezačal.")).toBeInTheDocument();
  });

  it("gives the same age for a check above and below", async () => {
    const data = design();
    data.workspaces[2].lastActivity!.at = daysAgo(23.7);
    await open(data);
    expect(screen.getAllByTestId("check-progress-waiting")[2]).toHaveTextContent("stojí 24 dní");
    expect(screen.getAllByTestId("check-progress-event")[2]).toHaveTextContent("před 24 dny");
  });

  it("does not call an event done while a second person is missing", async () => {
    const data = design();
    data.workspaces = [
      check("read", { done: HOUR, needs_second_approval: HOUR }),
      check("ready", { done: HOUR }, { recording: PLZEN, work: "done" }),
    ];
    data.disputes = { total: 0, items: [] };
    await open(data);

    const [read, ready] = screen.getAllByTestId("check-progress-event");
    expect(within(read).getAllByRole("cell")[1]).toHaveTextContent("Čeká na druhé čtení");
    expect(within(ready).getAllByRole("cell")[1]).toHaveTextContent("Hotovo");
  });

  it("lists who is checking, with their last work and 30 days", async () => {
    await open(design());

    const [eva, unknown] = screen.getAllByTestId("check-progress-person");
    expect(eva).toHaveTextContent("Eva Malá");
    expect(eva).toHaveTextContent("Praha 12. 10. 2026 · včera");
    expect(eva).toHaveTextContent("4 h 20 min");
    expect(unknown).toHaveTextContent("před 40 dny");
    expect(unknown).not.toHaveTextContent("0000");
  });

  it("says so when nothing waits", async () => {
    await open({
      catalogId: CATALOG_ID,
      workspaces: [],
      notStarted: [notStarted("x", HOUR, {})],
      people: [],
      contributors: {},
      disputes: { total: 0, items: [] },
    });

    expect(screen.getByText("Nic na nikoho nečeká.")).toBeInTheDocument();
    expect(screen.getByTestId("check-progress-summary")).toHaveTextContent("Zatím není hotovo nic.");
    expect(screen.getByText("Zatím nikdo žádný přepis nezkontroloval.")).toBeInTheDocument();
  });

  it("reports a failure instead of showing that nothing waits, and tries again", async () => {
    vi.mocked(fetchJson).mockRejectedValueOnce(new ApiError("Broken", 500));
    show();

    expect(await screen.findByRole("alert")).toHaveTextContent("Průběh kontrol se nepodařilo načíst.");
    expect(screen.queryByText("Nic na nikoho nečeká.")).toBeNull();
    vi.mocked(fetchJson).mockResolvedValue(design());
    await userEvent.click(screen.getByRole("button", { name: "Zkusit znovu" }));
    expect(await screen.findByText("Čeká na někoho")).toBeInTheDocument();
  });
});
