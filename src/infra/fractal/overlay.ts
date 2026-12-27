/**
 * FORK 2026-12-26: the install's own Fractal doctrine sections, read for `fractal.overlays` (src/shared/fractal-overlay.ts
 * has the why). One file per section, `<dir>/<name>.md`; the folder is `$TINKERCLAW_FRACTAL_OVERLAY_DIR`, else
 * `~/.openclaw/workspace/fractal-overlays` (the workspace the tinker-bridge worker also reads its prompt overrides
 * from). No folder, an unreadable file or a strange name: that section keeps its neutral text.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FRACTAL_OVERLAY_NAME } from "../../shared/fractal-overlay.js";

export const FRACTAL_OVERLAY_DIR_ENV = "TINKERCLAW_FRACTAL_OVERLAY_DIR";
/** A section is a few paragraphs; anything larger is not one. */
export const FRACTAL_OVERLAY_MAX_BYTES = 64 * 1024;

export function resolveFractalOverlayDir(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env[FRACTAL_OVERLAY_DIR_ENV]?.trim() ||
    path.join(os.homedir(), ".openclaw", "workspace", "fractal-overlays")
  );
}

/** `{ <name>: text }` for each `<name>.md` in the folder; `{}` when there is none. */
export function readFractalOverlays(
  dir: string = resolveFractalOverlayDir(),
): Record<string, string> {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const file of files.toSorted()) {
    const name = file.endsWith(".md") ? file.slice(0, -3) : "";
    if (!FRACTAL_OVERLAY_NAME.test(name)) {
      continue;
    }
    const p = path.join(dir, file);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size <= FRACTAL_OVERLAY_MAX_BYTES) {
        out[name] = fs.readFileSync(p, "utf8");
      }
    } catch {
      /* unreadable: the neutral text stays */
    }
  }
  return out;
}
