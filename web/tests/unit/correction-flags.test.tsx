import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { CorrectionFlags } from "@/components/correction/correction-flags";
import type { SpanView } from "@/components/correction/correction-types";
import messages from "../../messages/en.json";

function labels(kind: "SEGMENT" | "GAP"): string[] {
  const span = { kind, flags: [] } as unknown as SpanView;
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <CorrectionFlags span={span} pendingKind={undefined} busy={false} onToggle={() => {}} />
    </NextIntlClientProvider>,
  );
  return screen.getAllByRole("button").map((button) => button.textContent ?? "");
}

describe("CorrectionFlags", () => {
  it("offers the audio problems first on a segment", () => {
    const offered = labels("SEGMENT");
    expect(offered[0]).toBe("Unclear");
    expect(offered).toContain("Transcription missing");
    expect(offered).toHaveLength(7);
  });

  it("offers Transcription missing first on a gap", () => {
    const offered = labels("GAP");
    expect(offered[0]).toBe("Transcription missing");
    expect(offered).toHaveLength(7);
  });
});
