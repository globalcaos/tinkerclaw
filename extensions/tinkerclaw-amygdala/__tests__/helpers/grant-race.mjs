/**
 * Loaded into a hook process with `node --import`: it stops the process at the moment it records a grant as used, until
 * the other process of the race (`GRANT_RACE_DIR`) is there too. By then both have found the grant unused, which is the
 * gap that two hooks running at once fall into. It gives up waiting after 10 s, so a hook that never gets there cannot
 * hang the other.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const { appendFileSync, openSync } = fs;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
let met = false;

function meet() {
  if (met) {
    return;
  }
  met = true;
  const dir = process.env.GRANT_RACE_DIR;
  fs.writeFileSync(join(dir, String(process.pid)), "");
  const end = Date.now() + 10_000;
  while (fs.readdirSync(dir).length < 2 && Date.now() < end) {
    Atomics.wait(sleeper, 0, 0, 5);
  }
}

fs.appendFileSync = (path, ...rest) => {
  if (String(path).endsWith("owner-grants-used.jsonl")) {
    meet();
  }
  return appendFileSync(path, ...rest);
};
fs.openSync = (path, flags, ...rest) => {
  if (String(flags).includes("x")) {
    meet();
  }
  return openSync(path, flags, ...rest);
};
syncBuiltinESMExports();
