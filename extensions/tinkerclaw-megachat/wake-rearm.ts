// FORK 2026-12-11 (bug-log `ticket-wake-dies-with-its-process`): a ticket's wake to its root is a transient systemd
// unit; a reboot removes every one and a crash makes them exit. The ticket tool keeps each duty on disk
// (`<state dir>/ticket-wakes/`), and `openclaw-ticket.mjs rearm` starts the ones whose unit is gone. This runs it at
// gateway start.
//
// WHEN. gateway_start fires once the sidecars are ready ("gateway ready"); the main-session recovery is scheduled
// inside the sidecars with a 5 s delay, so this runs BEFORE recovery resumes the tickets. That is the order the
// restart skill uses too (watchers armed first, turns resumed after): a turn the stop cut stays `running` in the
// store until its resume ends, so the re-armed watcher waits for that end instead of reading the cut as a finish.
// A wake whose turn already ended while no watcher lived is owed and is sent once by the re-armed watcher
// (wake-on-finish.mjs --armed-at).
//
// HOW. A child process, never in the gateway's thread: `rearm` calls systemctl once or twice per record.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultTicketToolPath } from "./butler-contract.js";

// 2026-12-11 17:50 (bug-log `wake-rearm-path-in-a-build`): `./cli/` beside this module exists in the source tree
// and in dist/extensions/tinkerclaw-megachat/, but the gateway loads this code as a chunk at the top of dist/, where
// it does not; the first live start logged "wake rearm failed: Node.js v22.23.4". Order: the plugin's locator (env
// override, source copy), the copy beside this module, the built plugin's copy seen from a chunk in dist/.
export function findTicketCli(here: string = path.dirname(fileURLToPath(import.meta.url))): string {
  const candidates = [
    defaultTicketToolPath(),
    path.join(here, "cli", "openclaw-ticket.mjs"),
    path.join(here, "extensions", "tinkerclaw-megachat", "cli", "openclaw-ticket.mjs"),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) ?? "";
}

export const TICKET_CLI = findTicketCli();

export type RearmLog = { info?: (line: string) => void; warn?: (line: string) => void };
export type RearmRunner = (
  file: string,
  args: string[],
  done: (error: Error | null, stdout: string, stderr: string) => void,
) => void;

const defaultRunner: RearmRunner = (file, args, done) => {
  execFile(file, args, { timeout: 120_000, encoding: "utf8" }, (error, stdout, stderr) =>
    done(error, stdout, stderr),
  );
};

/** Run `openclaw-ticket.mjs rearm` once; every line it prints is logged. Resolves when it has ended, never throws. */
export function rearmTicketWakes(
  log: RearmLog,
  run: RearmRunner = defaultRunner,
  cli: string = TICKET_CLI,
): Promise<void> {
  return new Promise((resolve) => {
    if (!cli) {
      log.warn?.("[megachat] wake rearm failed: openclaw-ticket.mjs not found");
      resolve();
      return;
    }
    run(process.execPath, [cli, "rearm"], (error, stdout, stderr) => {
      for (const line of stdout.split("\n").filter((l) => l.trim())) {
        log.info?.(`[megachat] wake rearm: ${line}`);
      }
      if (error) {
        const why = stderr.trim().split("\n").at(-1) || error.message;
        log.warn?.(`[megachat] wake rearm failed: ${why}`);
      }
      resolve();
    });
  });
}
