/** Reading chat transcripts, for the helper scripts of the routines beside this file. */
import fs from "node:fs";
import readline from "node:readline";

/**
 * The lines of one transcript. FORK 2026-12-22 (bug id `cron-scan-vanished-transcript`): a chat can be reset or archived
 * between the look at the folder and this read. Its file is gone then, which ends this transcript, not the whole scan.
 * A file that is there but cannot be read is named on stderr.
 */
export async function* transcriptLines(file) {
  const lines = readline.createInterface({
    input: fs.createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  try {
    yield* lines;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      process.stderr.write(`not read: ${file}: ${error?.message ?? error}\n`);
    }
  }
}

/** When a record was written, in epoch ms; undefined when it carries no time. Copies of a chat keep the old times. */
export function recordMs(record) {
  for (const time of [record?.timestamp, record?.message?.timestamp]) {
    const ms = typeof time === "string" ? Date.parse(time) : time;
    if (Number.isFinite(ms)) {
      return ms;
    }
  }
  return undefined;
}
