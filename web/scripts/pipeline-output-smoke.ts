/**
 * The pipeline's own output read by the web app, against a real PostgreSQL.
 *
 * Both sides are tested against contracts/catalog-csv.json; here they meet.
 * tests/test_pipeline_end_to_end.py writes the files (only the GPU backends are
 * faked there), then this runs the catalog sync, the transcript loader and the
 * audio route's path checks on them. From the repository root, with a directory
 * that does not exist yet and a migrated throwaway database:
 *
 *   export BESEDY_PIPELINE_OUTPUT_DIR=/tmp/besedy-pipeline-output
 *   uv run pytest tests/test_pipeline_end_to_end.py -k test_added_recording
 *   cd web && DATABASE_URL=... npm run test:pipeline-output-smoke
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

async function main() {
  assert(process.env.DATABASE_URL, 'DATABASE_URL must name a migrated throwaway database');
  const root = process.env.BESEDY_PIPELINE_OUTPUT_DIR;
  assert(root, 'BESEDY_PIPELINE_OUTPUT_DIR must name the files the Python test kept');
  const metadataCatalogPath = await fs.realpath(path.join(root, 'text/catalogs/audio_catalog.csv'));
  const catalogId = path.basename(metadataCatalogPath, '.csv').replace('audio_catalog_', '');
  const derivedCsv = (suffix: string) => metadataCatalogPath.replace(/\.csv$/, `${suffix}.csv`);
  // The config the pipeline ran with. Playback copies lie outside its text
  // data directory, so the web has to be allowed to read them, as in production.
  process.env.BESEDY_CONFIG = path.join(root, 'besedy.toml');
  process.env.BESEDY_ALLOWED_PATHS = path.join(root, 'audio');
  process.env.BESEDY_ARCHIVE_ID = catalogId;

  const { default: prisma } = await import('@/lib/db');
  const { registerArchiveSource } = await import('@/lib/archive-registration');
  const { syncCatalogGroup } = await import('@/lib/catalog-sync');
  const { getCatalogEntry, getFullCatalogEntry, loadEnrichedCatalogEntries } = await import('@/lib/catalog');
  const { resolveTranscriptsPath } = await import('@/lib/paths');
  const { getAvailableFormats, getAvailableTranscripts, loadTranscript } = await import('@/lib/transcript');
  const { rewritePath, validatePathAsync } = await import('@/lib/security/path-validation');
  const { checkReadableFile } = await import('@/lib/readable-file');

  await registerArchiveSource({
    metadataCatalogPath,
    archivedCatalogPath: derivedCsv('_loudness_archived'),
    duplicatesCatalogPath: derivedCsv('_duplicates'),
  });
  try {
    const sync = await syncCatalogGroup(catalogId);
    assert.equal(sync.status, 'success', sync.error);

    const recordings = await loadEnrichedCatalogEntries(catalogId);
    assert.deepEqual(
      recordings.map(({ filename, duration, isActionable, duplicateCount }) =>
        ({ filename, duration, isActionable, duplicateCount })
      ).sort((a, b) => String(a.filename).localeCompare(String(b.filename))),
      [
        { filename: 'evening.wav', duration: '00:00:03', isActionable: true, duplicateCount: 0 },
        { filename: 'lecture.wav', duration: '00:00:03', isActionable: true, duplicateCount: 1 },
        { filename: 'talk.mp3', duration: '00:00:03', isActionable: true, duplicateCount: 0 },
      ],
    );
    const lecture = recordings.find(({ filename }) => filename === 'lecture.wav')!;
    const details = await getFullCatalogEntry(catalogId, lecture.hash);
    assert.deepEqual(
      details?.duplicates.map((duplicate) => path.basename(duplicate['Duplicate Path'])),
      ['backup of lecture.wav'],
    );

    const transcriptsPath = resolveTranscriptsPath(catalogId);
    for (const { hash, filename } of recordings) {
      const { backends } = await getAvailableTranscripts(transcriptsPath, hash);
      assert.deepEqual(backends, ['faster-whisper/large-v3@silero_vad_v6@lang-cs'], filename);
      const transcript = await loadTranscript(transcriptsPath, hash, backends[0]);
      assert.deepEqual(
        transcript?.segments.map((segment) => segment.text),
        [`Dobrý den ${hash.slice(0, 8)}`],
        filename,
      );
      const downloads = await getAvailableFormats(transcriptsPath, hash, backends[0]);
      assert.deepEqual(downloads?.formats, ['json', 'txt', 'srt', 'vtt'], filename);

      const entry = await getCatalogEntry(catalogId, hash);
      for (const [audioPath, extension] of [
        [entry?.compressedPath, '.webm'],
        [entry?.compressedAacPath, '.m4a'],
      ]) {
        assert(audioPath, `${filename} has no ${extension} path`);
        const { valid, resolvedPath, reason } = await validatePathAsync(rewritePath(audioPath));
        assert(valid, `${audioPath}: ${reason}`);
        assert.equal(path.extname(resolvedPath), extension);
        const file = await checkReadableFile(resolvedPath);
        assert(file.ok && file.stat.size > 0, `${audioPath} is not a readable audio file`);
      }
    }
    console.log(`The web app reads all ${recordings.length} recordings of the pipeline output`);
  } finally {
    await prisma.workflowGroup.delete({ where: { id: catalogId } });
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
