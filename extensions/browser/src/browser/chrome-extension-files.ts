import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * FORK: where the bundled Chrome extension lives, for `openclaw browser extension install`, which copies
 * it, and for the relay, which serves it to browsers that update themselves.
 *
 * Built: this module is a chunk at the root of dist/, and scripts/runtime-postbuild.mjs copies the
 * extension beside the plugins. Source: src/browser and src/cli sit at the same depth.
 */
export function bundledChromeExtensionDir(
  here = path.dirname(fileURLToPath(import.meta.url)),
): string {
  const built = path.resolve(here, "extensions/tinkerclaw-browser-relay/chrome-extension");
  const source = path.resolve(here, "../../../tinkerclaw-browser-relay/chrome-extension");
  return fs.existsSync(path.join(built, "manifest.json")) ? built : source;
}
