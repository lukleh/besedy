import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ default: {} }));

import { activityEventsSql } from "@/lib/correction/overview";
import { CARRIED_OVER_ACTOR_KEY, isCarriedOverActor } from "@/lib/correction/system-actor";

describe("system actor", () => {
  it("tells the system's key from an account's", () => {
    expect(isCarriedOverActor(CARRIED_OVER_ACTOR_KEY)).toBe(true);
    expect(isCarriedOverActor("user-1")).toBe(false);
    expect(isCarriedOverActor(null)).toBe(false);
  });

  // The overviews build their people, a recording's contributors and its last
  // activity from this one list of actions, so the system is left out here.
  it("is left out of what people did in a workspace", () => {
    const query = activityEventsSql(["ws-1"]);
    const notes = query.sql.slice(query.sql.indexOf("FROM transcript_span_comment"));

    expect(notes).toContain("actor_key <> ?");
    expect(query.values.at(-1)).toBe(CARRIED_OVER_ACTOR_KEY);
  });
});
