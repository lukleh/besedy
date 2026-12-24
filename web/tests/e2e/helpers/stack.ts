import { execFileSync } from "node:child_process";

/**
 * Run a command in the test stack's web container and return its output. The
 * files the app writes belong to the container's own user, so a test reads and
 * removes them from there.
 */
export function execInWebContainer(...command: string[]): string {
  return execFileSync(
    "bash",
    ["../scripts/run_web_compose.sh", "test", "exec", "-T", "web", ...command],
    { encoding: "utf-8" }
  );
}
