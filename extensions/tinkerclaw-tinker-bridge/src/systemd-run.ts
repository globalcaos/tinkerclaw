// FORK 2026-12-02 (TINKER_UI_DESIGN_BIBLE/bug-log.md `bridge-no-systemd`): can this machine start a
// worker as a systemd user unit?
//
// worker.ts starts every claude worker through `systemd-run --user`. A container, and any other
// machine without systemd, has no such program: each turn died with `spawn systemd-run ENOENT`.
// The answer is `systemd-run` found as an executable on PATH, read once per gateway process. When
// it is no, the worker starts claude as a direct child on pipes (worker.ts start), no unit exists,
// and nothing may ask systemd about one.
import fs from "node:fs";
import path from "node:path";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

/** Where execvp looks when the environment has no PATH at all. */
const DEFAULT_SEARCH_PATH = "/usr/local/bin:/bin:/usr/bin";

/** Is `name` an executable file in one of PATH's directories? */
export function isExecutableOnPath(name: string, searchPath: string | undefined): boolean {
  return (searchPath ?? DEFAULT_SEARCH_PATH)
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) => {
      const file = path.join(dir, name);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
}

let answer: boolean | null = null;
let directStartWarned = false;

/** Whether workers run as systemd user units here. Looked up once, then remembered. */
export function canStartSystemdUnit(): boolean {
  answer ??= isExecutableOnPath("systemd-run", process.env.PATH);
  return answer;
}

/** Say once per gateway process what an install without systemd does without. */
export function warnDirectStartOnce(): void {
  if (directStartWarned) {
    return;
  }
  directStartWarned = true;
  log.warn(
    "systemd-run is not on PATH: claude workers start as direct children of the gateway, on pipes. " +
      "This install does without a systemd unit per worker, so there is no memory limit or memory accounting per worker, " +
      "no OOM score that makes the kernel take a worker before the gateway, " +
      "no lower CPU weight for one-shot workers, and no worker that survives a gateway restart.",
  );
}

/** Test seam: answer yes or no without touching PATH; null looks at the machine again. */
export function setSystemdUnitAnswerForTest(value: boolean | null): void {
  answer = value;
  directStartWarned = false;
}
