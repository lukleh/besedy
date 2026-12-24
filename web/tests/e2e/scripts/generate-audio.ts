/**
 * Generate test audio files using ffmpeg
 *
 * Creates synthetic audio files (sine waves and noise) for E2E testing.
 * These files are gitignored and regenerated on each test run.
 */

import { execFileSync } from "child_process";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { TEST_AUDIO_FILES, type TestAudioFile } from "../../../prisma/test-data";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Check if ffmpeg is available
 */
export function checkFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate a single test audio file
 */
export async function generateAudioFile(
  outputDir: string,
  spec: TestAudioFile
): Promise<string> {
  const outputPath = path.join(outputDir, spec.filename);

  // Generate the audio using ffmpeg
  // -f lavfi: use libavfilter input
  // sine / anoisesrc: generate a sine wave or (seeded, so repeatable) noise
  // -ar 16000: sample rate 16kHz (matches production requirement)
  // -ac 1: mono channel
  const source =
    spec.frequency === null
      ? `anoisesrc=color=brown:amplitude=0.1:seed=1:sample_rate=16000:duration=${spec.duration}`
      : `sine=frequency=${spec.frequency}:duration=${spec.duration}`;
  const args = [
    "-y", // overwrite output
    "-f",
    "lavfi",
    "-i",
    source,
    "-ar",
    "16000",
    "-ac",
    "1",
    "-c:a",
    "pcm_s16le", // 16-bit PCM
    outputPath,
  ];

  execFileSync("ffmpeg", args, { stdio: "ignore" });

  return outputPath;
}

/**
 * Generate compressed WebM version (for streaming)
 */
export async function generateCompressedAudio(
  wavPath: string,
  outputDir: string,
  hash: string
): Promise<string> {
  const compressedDir = path.join(outputDir, "compressed");
  await fs.mkdir(compressedDir, { recursive: true });

  const outputPath = path.join(compressedDir, `${hash}.webm`);

  const args = [
    "-y",
    "-i",
    wavPath,
    "-c:a",
    "libopus",
    "-b:a",
    "64k",
    outputPath,
  ];

  execFileSync("ffmpeg", args, { stdio: "ignore" });

  return outputPath;
}

/**
 * Generate the AAC-in-MP4 copy WebKit browsers play (#291), next to the WebM.
 * ffmpeg's built-in AAC encoder, so hosts without libfdk_aac can build it.
 */
export async function generateAacCopy(
  wavPath: string,
  outputDir: string,
  hash: string
): Promise<string> {
  const compressedDir = path.join(outputDir, "compressed");
  await fs.mkdir(compressedDir, { recursive: true });

  const outputPath = path.join(compressedDir, `${hash}.m4a`);

  const args = [
    "-y",
    "-i",
    wavPath,
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    "-movflags",
    "+faststart",
    outputPath,
  ];

  execFileSync("ffmpeg", args, { stdio: "ignore" });

  return outputPath;
}

/**
 * Generate all test audio files
 */
export async function generateAllAudio(fixturesDir: string): Promise<void> {
  const audioDir = path.join(fixturesDir, "audio");
  await fs.mkdir(audioDir, { recursive: true });

  if (!checkFfmpeg()) {
    throw new Error("ffmpeg is required but not found. Install it with: sudo apt install ffmpeg");
  }

  console.log("Generating test audio files...");

  for (const spec of TEST_AUDIO_FILES) {
    const wavPath = await generateAudioFile(audioDir, spec);
    await generateCompressedAudio(wavPath, audioDir, spec.hash);
    await generateAacCopy(wavPath, audioDir, spec.hash);
    // The staged 16 kHz WAV a machine transcript was made from, named by hash
    // as the pipeline names it; correction fingerprints it (ADR 0012).
    await fs.mkdir(path.join(audioDir, "audio_staged"), { recursive: true });
    await fs.copyFile(wavPath, path.join(audioDir, "audio_staged", `${spec.hash}.wav`));
    console.log(`  Generated: ${spec.filename} (${spec.duration}s, ${spec.frequency === null ? "noise" : `${spec.frequency}Hz`})`);
  }

  console.log(`Generated ${TEST_AUDIO_FILES.length} audio files in ${audioDir}`);
}

// Run if executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const fixturesDir = path.join(__dirname, "..", "fixtures");
  generateAllAudio(fixturesDir).catch(console.error);
}
