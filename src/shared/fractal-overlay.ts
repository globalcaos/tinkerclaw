/**
 * FORK 2026-12-26 — an install's own text for a section of the Fractal doctrine.
 *
 * FOR. The doctrine (extensions/tinkerclaw-fractal-reflection/fractal-prompt.md) ships in the public repo, and one of
 * its sections named one install's lab and customer systems: the wiki pages to write, a customer site and its robot
 * maker. The public file now carries a neutral version of such a section between two markers:
 *
 *   <!-- fractal-overlay:<name> · any note -->
 *   …neutral text…
 *   <!-- /fractal-overlay:<name> -->
 *
 * and an install puts its own text in `<workspace>/fractal-overlays/<name>.md` (bible §5.76: data outside the repo).
 * Each block is replaced by that file's text, trimmed, or by the neutral text when there is none; the markers never
 * reach the model. With the overlay file holding the old section, the assembled prompt is byte for byte the old one.
 *
 * WHO. The page (tinker-ui app.ts, the core of every Fractal prompt, overlays from `fractal.overlays`) and the gateway
 * read this module; the tinker-bridge worker keeps its own copy (extensions/tinkerclaw-tinker-bridge/src/fractal-overlay.ts)
 * because an extension does not import src/. The two must agree: the same marker and the same rule.
 *
 * CHANGE. A new private section: wrap its neutral text in the markers, put the install's text in the overlay folder.
 * A block needs a neutral body of at least one line: an empty one is not matched, and its markers would stay.
 */

/** One marked block: name, then the neutral text between the markers. */
export const FRACTAL_OVERLAY_BLOCK =
  /<!-- fractal-overlay:([a-z0-9-]+)(?: [^\n]*?)? -->\n+([\s\S]*?)\n+<!-- \/fractal-overlay:\1 -->/g;

/** A name an overlay file may have: `<name>.md`, lower-case words and dashes. */
export const FRACTAL_OVERLAY_NAME = /^[a-z0-9-]+$/;

/** `text` with each marked block replaced by its overlay, or by its own neutral text when no overlay has words. */
export function applyFractalOverlays(
  text: string,
  overlays: Readonly<Record<string, string>> | null | undefined,
): string {
  return text.replace(FRACTAL_OVERLAY_BLOCK, (_block, name: string, neutral: string) => {
    const own = overlays && Object.hasOwn(overlays, name) ? overlays[name] : undefined;
    return typeof own === "string" && own.trim() !== "" ? own.trim() : neutral;
  });
}
