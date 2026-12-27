// FORK 2026-12-26: chat pictures did not open, on the PC nor on the phone. /tinker/diagrams/ is served from tinker-ui/dist/diagrams only (a build re-copies it from
// public/diagrams). Workers also save chat pictures straight into ~/.openclaw/tinker/diagrams, which nothing
// served: 39 of the 42 top-level files there opened as 404 or as an older copy. A top-level file is now looked for
// in both folders and the newest copy wins. Page folders (/diagrams/<page>/...) keep the dist-only rule.
// Used by scripts/tinker-prod-ui.mjs (the PC and phone road) and extensions/tinkerclaw-tinker (the gateway).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const OWN_DIAGRAMS = path.join(os.homedir(), ".openclaw", "tinker", "diagrams");

function regularFile(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

/**
 * The file to serve for `rel` ("/diagrams/<name>", relative to /tinker), or null when `rel` is not a top-level
 * diagram or no copy exists. The dist copy is checked as the caller checks it today; a copy in an extra folder
 * counts only when its real path stays inside that folder's real path, so a symlink there cannot reach out.
 * @returns {{ file: string, stat: fs.Stats } | null}
 */
export function pickDiagramFile(rel, distDir, extraDirs = [OWN_DIAGRAMS]) {
  const m = /^\/diagrams\/([^/]+)$/.exec(rel);
  if (!m || m[1] === "." || m[1] === ".." || m[1].includes("\0")) return null;
  const name = m[1];
  const found = [];
  // A build copies public/diagrams into dist and stamps every copy with the build time (3,360 of 3,492 files at
  // 06:02 on 26 Dec), so the public copy, written at the same moment as the dist one, carries the picture's own
  // time. dist counts only for a picture public does not have.
  const publicFile = path.join(path.dirname(distDir), "public", "diagrams", name);
  const publicStat = regularFile(publicFile);
  const distFile = path.join(distDir, "diagrams", name);
  const distStat = publicStat ? null : regularFile(distFile);
  if (publicStat) found.push({ file: publicFile, stat: publicStat });
  else if (distStat) found.push({ file: distFile, stat: distStat });
  for (const dir of extraDirs) {
    let realDir;
    let real;
    try {
      realDir = fs.realpathSync(dir);
      real = fs.realpathSync(path.join(dir, name));
    } catch {
      continue;
    }
    if (!real.startsWith(realDir + path.sep)) continue;
    const stat = regularFile(real);
    if (stat) found.push({ file: real, stat });
  }
  if (found.length === 0) return null;
  return found.reduce((a, b) => (b.stat.mtimeMs > a.stat.mtimeMs ? b : a));
}
