import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventListResults } from "@/components/catalog/event-list-results";

const { downloadedEvents } = vi.hoisted(() => ({
  downloadedEvents: new Map<number, string>(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, values?: Record<string, unknown>) => {
    if (key === "recordingsMobile") return `Recordings: ${values?.count ?? ""}`;
    if (key === "sourcesMobile") return `Sources: ${values?.count ?? ""}`;
    if (key === "ordinal") return `${values?.index}/${values?.count}`;
    if (key === "ordinalAria")
      return `Session ${values?.index} of ${values?.count}`;
    return key;
  },
}));

vi.mock("@/hooks/use-downloads", () => ({
  useDownloadedEvents: () => downloadedEvents,
}));

const BASE_PROPS = {
  catalogId: "20260101_120000",
  dateYearFilter: "all",
  events: [
    {
      id: 1,
      title: null,
      location: { id: 7, name: "Prague" },
      dateYear: 2024,
      dateMonth: 5,
      dateDay: 2,
      sessionIndex: 1,
      sessionOrdinal: 1,
      sessionCount: 1,
      released: true,
      recordingCount: 3,
      sourceCount: 2,
      artworkStatus: "published" as const,
      primaryAudioHash: "a".repeat(64),
      primaryTitle: "Primary track",
      playback: null,
    },
  ],
  hasActiveFilters: false,
  locationFilter: "all",
  locationOptions: [],
  onDateYearFilterChange: vi.fn(),
  onLocationFilterChange: vi.fn(),
  onReleasedFilterChange: vi.fn(),
  onSort: vi.fn(),
  releasedFilter: "all" as const,
  sortDir: "desc" as const,
  sortKey: "date" as const,
  yearOptions: [2024],
};

describe("EventListResults", () => {
  beforeEach(() => {
    downloadedEvents.clear();
  });

  it("shows listener columns without owner-only fields", () => {
    render(<EventListResults {...BASE_PROPS} showAllColumns={false} showReleaseState={false} />);

    expect(screen.getByText("columnDate")).toBeInTheDocument();
    expect(screen.getByText("columnLocation")).toBeInTheDocument();
    expect(screen.getByText("columnProgress")).toBeInTheDocument();
    expect(screen.queryByText("columnRecordings")).not.toBeInTheDocument();
    expect(screen.queryByText("columnStatus")).not.toBeInTheDocument();
    expect(screen.queryByText("Recordings: 3")).not.toBeInTheDocument();
    expect(screen.queryByText("released")).not.toBeInTheDocument();
  });

  it("keeps release visibility without owner-only columns", () => {
    render(<EventListResults {...BASE_PROPS} showAllColumns={false} showReleaseState />);

    expect(screen.queryByText("columnRecordings")).not.toBeInTheDocument();
    expect(screen.getAllByText("released").length).toBeGreaterThan(0);
  });

  it("links the desktop event by its date and place, without its title", () => {
    render(
      <EventListResults
        {...BASE_PROPS}
        events={[{ ...BASE_PROPS.events[0], title: "Morning talk" }]}
        showAllColumns={false}
        showReleaseState={false}
      />
    );

    expect(screen.getByRole("link", { name: /2024.*Prague/ })).toHaveAttribute(
      "href", "/catalog/20260101_120000/event/1"
    );
    expect(screen.queryByText("Morning talk")).not.toBeInTheDocument();
  });

  it("says that an event with recordings has no primary one", () => {
    render(
      <EventListResults
        {...BASE_PROPS}
        events={[{ ...BASE_PROPS.events[0], released: false, primaryTitle: null }]}
        showAllColumns
        showReleaseState
      />
    );

    expect(screen.getByText("missingPrimary")).toBeInTheDocument();
  });

  it("keeps the mobile card limited to date and location", () => {
    render(<EventListResults {...BASE_PROPS} showAllColumns showReleaseState />);

    const mobileCard = screen.getByTestId("event-card-1");

    expect(mobileCard.tagName).toBe("BUTTON");
    expect(mobileCard).toHaveAttribute("type", "button");
    expect(screen.getByRole("button", { name: /May 2, 2024/i })).toBe(mobileCard);
    expect(within(mobileCard).getByText("May 2, 2024")).toBeInTheDocument();
    expect(within(mobileCard).getByText("Prague")).toBeInTheDocument();
    expect(within(mobileCard).queryByText("Recordings: 3")).not.toBeInTheDocument();
    expect(within(mobileCard).queryByText("Primary track")).not.toBeInTheDocument();
    expect(within(mobileCard).queryByText("released")).not.toBeInTheDocument();
  });

  it("marks every event of a day that holds more than one, the first included", () => {
    render(
      <EventListResults
        {...BASE_PROPS}
        events={[
          {
            ...BASE_PROPS.events[0],
            id: 1,
            sessionIndex: 1,
            sessionOrdinal: 1,
            sessionCount: 2,
          },
          {
            ...BASE_PROPS.events[0],
            id: 2,
            sessionIndex: 3,
            sessionOrdinal: 2,
            sessionCount: 2,
          },
        ]}
        showAllColumns
        showReleaseState
      />
    );

    // Two layouts render in parallel, so each event contributes two badges.
    const badges = screen.getAllByTestId("session-ordinal");
    expect(badges).toHaveLength(4);
    // Desktop table first, then mobile cards: 1/2 and 2/2 in each layout.
    expect(badges.map((badge) => badge.textContent)).toEqual([
      "1/2Session 1 of 2",
      "2/2Session 2 of 2",
      "1/2Session 1 of 2",
      "2/2Session 2 of 2",
    ]);

    // The first session is marked as plainly as the second.
    expect(
      within(screen.getByTestId("event-card-1")).getByTestId("session-ordinal")
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("event-card-2")).getByTestId("session-ordinal")
    ).toBeInTheDocument();
  });

  it("leaves an ordinary single-event day unmarked", () => {
    render(
      <EventListResults
        {...BASE_PROPS}
        showAllColumns
        showReleaseState
      />
    );

    expect(screen.queryByTestId("session-ordinal")).not.toBeInTheDocument();
  });

  it("keeps the badge off a line of its own so rows stay the same height", () => {
    render(
      <EventListResults
        {...BASE_PROPS}
        events={[
          {
            ...BASE_PROPS.events[0],
            sessionIndex: 3,
            sessionOrdinal: 2,
            sessionCount: 2,
          },
        ]}
        showAllColumns
        showReleaseState
      />
    );

    // The regression this guards: a badge in a block of its own made the few
    // multi-session rows taller than the rest.
    for (const badge of screen.getAllByTestId("session-ordinal")) {
      expect(badge.parentElement).toHaveClass("flex", "items-center");
      expect(badge).toHaveClass("h-5");
    }
  });

  it("shows the download icon on a downloaded event", () => {
    downloadedEvents.set(1, "complete");

    render(<EventListResults {...BASE_PROPS} showAllColumns={false} showReleaseState={false} />);

    const marker = within(screen.getByTestId("event-card-1")).getByLabelText("downloaded");
    expect(marker.querySelector(".lucide-download")).toBeInTheDocument();
    expect(marker).toHaveClass("text-foreground");
  });

  it("shows the extra owner columns when enabled", () => {
    render(<EventListResults {...BASE_PROPS} showAllColumns showReleaseState />);

    expect(screen.getByText("columnRecordings")).toBeInTheDocument();
    expect(screen.getByText("columnStatus")).toBeInTheDocument();
    expect(screen.getAllByText("Primary track").length).toBeGreaterThan(0);
    expect(screen.getAllByText("released").length).toBeGreaterThan(0);
  });

  it("shows listening progress on the mobile event card", () => {
    render(
      <EventListResults
        {...BASE_PROPS}
        events={[
          {
            ...BASE_PROPS.events[0],
            playback: {
              positionSec: 900,
              durationSec: 3600,
              percent: 25,
              completed: false,
            },
          },
        ]}
        showAllColumns={false}
        showReleaseState={false}
      />
    );

    expect(screen.getAllByLabelText("percentListened").length).toBeGreaterThan(0);
    expect(screen.getAllByText("25%").length).toBeGreaterThan(0);
  });

  it("places desktop progress in the fixed rightmost column", () => {
    render(
      <EventListResults
        {...BASE_PROPS}
        events={[
          {
            ...BASE_PROPS.events[0],
            playback: {
              positionSec: 900,
              durationSec: 3600,
              percent: 25,
              completed: false,
            },
          },
        ]}
        showAllColumns={false}
        showReleaseState={false}
      />
    );

    const desktopTable = screen.getByRole("table");
    const progress = within(desktopTable).getByLabelText("percentListened");
    const progressCell = progress.closest("td");

    expect(progressCell).toBe(progressCell?.parentElement?.lastElementChild);
    expect(progressCell).toHaveClass("w-36", "text-right");
    expect(progress).toHaveClass("inline-flex");
  });
});
