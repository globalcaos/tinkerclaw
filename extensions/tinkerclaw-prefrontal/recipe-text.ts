/**
 * One reading of a recipe file's text, for every parser in this plugin.
 *
 * A file saved on Windows ends its lines in CRLF and may start with a byte order mark. Parsers that
 * looked for `---\n` saw no frontmatter in it: the recipe lost its slug, owner, parameters and
 * schedule, or was left out of the library, with no error.
 */

/** The text without a byte order mark and with every line ending in LF. */
export function normalizeRecipeText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

// The first line that is only `---` closes the block, also when the block is empty or the file ends there.
const FRONTMATTER_RE = /^---[ \t]*\n(?:([\s\S]*?)\n)??---[ \t]*(?:\n|$)/;

/** The YAML between the `---` fences (null when the file has no frontmatter) and the normalized text after it. */
export function splitFrontmatter(text: string): { yaml: string | null; body: string } {
  const clean = normalizeRecipeText(text);
  const m = FRONTMATTER_RE.exec(clean);
  return m ? { yaml: m[1] ?? "", body: clean.slice(m[0].length) } : { yaml: null, body: clean };
}
