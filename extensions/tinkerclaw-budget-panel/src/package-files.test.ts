import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf-8");

/** The entry point and every module it loads, as paths in the package. */
function loaded(file: string, seen = new Set<string>()): Set<string> {
  if (!seen.has(file)) {
    seen.add(file);
    for (const [, specifier] of read(file).matchAll(/\bfrom "(\.{1,2}\/[^"]+)\.js"/g)) {
      loaded(path.posix.join(path.posix.dirname(file), `${specifier}.ts`), seen);
    }
  }
  return seen;
}

it("the published package holds every module its entry point loads", () => {
  const { files } = JSON.parse(read("package.json")) as { files: string[] };
  const modules = [...loaded("index.ts")];
  expect(modules.length).toBeGreaterThan(1);
  expect(modules.filter((file) => !files.includes(file))).toEqual([]);
});
