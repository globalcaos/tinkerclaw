/**
 * FORK 2026-12-26: the install's own sections of the Fractal doctrine, for the copy worker.ts appends to every worker's
 * system prompt. The public fractal-prompt.md carries a neutral version of a private section between
 * `<!-- fractal-overlay:<name> … -->` and `<!-- /fractal-overlay:<name> -->`; `<dir>/<name>.md` replaces it.
 *
 * TWIN. src/shared/fractal-overlay.ts (the page and the gateway) holds the same marker and the same rule, and
 * src/infra/fractal/overlay.ts the same folder; an extension does not import src/, so this is a copy. Change both.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FRACTAL_OVERLAY_DIR_ENV = "TINKERCLAW_FRACTAL_OVERLAY_DIR";
const MAX_BYTES = 64 * 1024;
const BLOCK =
  /<!-- fractal-overlay:([a-z0-9-]+)(?: [^\n]*?)? -->\n+([\s\S]*?)\n+<!-- \/fractal-overlay:\1 -->/g;
const NAME = /^[a-z0-9-]+$/;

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
    if (!NAME.test(name)) {
      continue;
    }
    const p = path.join(dir, file);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size <= MAX_BYTES) {
        out[name] = fs.readFileSync(p, "utf8");
      }
    } catch {
      /* unreadable: the neutral text stays */
    }
  }
  return out;
}

/** Each marked block replaced by its overlay, trimmed, or by its neutral text; the markers never stay. */
export function applyFractalOverlays(
  text: string,
  overlays: Readonly<Record<string, string>> | null | undefined,
): string {
  return text.replace(BLOCK, (_block, name: string, neutral: string) => {
    const own = overlays && Object.hasOwn(overlays, name) ? overlays[name] : undefined;
    return typeof own === "string" && own.trim() !== "" ? own.trim() : neutral;
  });
}

/** The doctrine text with this install's sections in; the folder is read on each call (once per worker spawn). */
export function withFractalOverlays(text: string, dir?: string): string {
  return applyFractalOverlays(text, readFractalOverlays(dir));
}
