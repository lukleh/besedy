#!/usr/bin/env tsx
/**
 * One-time cutover for ADR 0018: store the gaps of every live check started
 * before gaps were pieces. Run once after the migration; see
 * docs/web/data-and-database.md. Without --apply it only reports.
 */
import { stat } from "node:fs/promises";
import { parseArgs } from "node:util";

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: "boolean" },
      workspace: { type: "string" },
      "map-path": { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(`Usage: npm run correction:store-gaps -- [--apply] [--workspace <id>] [--map-path FROM=TO]

Stores, for every live correction workspace that has none yet, the gaps of at
least 10 s between its segments as pieces of the check. Without --apply
nothing is written. Marks made on gaps before they were pieces are listed as
oldMarks and not converted: say the same again on the gap in the check.

DATABASE_URL must select the intended database. The staged audio is read at
the path each workspace recorded and must have the size recorded with it;
--map-path rewrites a leading directory FROM to TO when this machine sees it
elsewhere. Exits 1 when a workspace could not be handled.`);
    return;
  }
  const maps = (values["map-path"] ?? []).map((entry) => {
    const at = entry.indexOf("=");
    if (at <= 0) throw new Error(`--map-path needs FROM=TO, got ${entry}`);
    return [entry.slice(0, at).replace(/\/+$/, ""), entry.slice(at + 1).replace(/\/+$/, "")] as const;
  });
  // Whole directories only, so /data does not also rewrite /data2.
  const mapped = (recorded: string) => {
    const hit = maps.find(([from]) => recorded.startsWith(`${from}/`));
    return hit ? hit[1] + recorded.slice(hit[0].length) : recorded;
  };

  const [{ default: prisma }, { storeWorkspaceGaps }, { readWavDurationSeconds }, { GAP_SAMPLE_RATE }] =
    await Promise.all([
      import("../src/lib/db"),
      import("../src/lib/correction/store-gaps"),
      import("../src/lib/correction/staged-audio"),
      import("../src/lib/correction/gaps"),
    ]);
  let failed = 0;
  let oldMarks = 0;
  try {
    const workspaces = await prisma.transcriptWorkspace.findMany({
      where: { status: "ACTIVE", ...(values.workspace ? { id: values.workspace } : {}) },
      orderBy: { createdAt: "asc" },
      select: { id: true, audioHash: true, stagedAudioPath: true, stagedAudioSize: true },
    });
    for (const workspace of workspaces) {
      try {
        const audioPath = mapped(workspace.stagedAudioPath);
        if (BigInt((await stat(audioPath)).size) !== workspace.stagedAudioSize) {
          throw new Error("the staged audio is not the size the workspace recorded");
        }
        const seconds = await readWavDurationSeconds(audioPath);
        if (seconds === null) throw new Error("the staged audio is not a PCM WAV file");
        const report = await storeWorkspaceGaps(workspace.id, Math.round(seconds * GAP_SAMPLE_RATE), {
          apply: Boolean(values.apply),
        });
        console.log(JSON.stringify({ audioHash: workspace.audioHash, ...report }));
        oldMarks += report.oldMarks.length;
      } catch (error) {
        failed += 1;
        console.log(
          JSON.stringify({
            audioHash: workspace.audioHash,
            workspaceId: workspace.id,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          })
        );
      }
    }
    console.error(
      `${workspaces.length} live workspaces, ${failed} with problems, ${oldMarks} old marks to say again${values.apply ? "" : " (dry run)"}`
    );
  } finally {
    await prisma.$disconnect();
  }
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
