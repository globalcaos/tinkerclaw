// After harvest-ui-strings.mjs --missing, review the new English UI labels and add them to ui-es.json.
// Run this script with --json to hand missing keys to translators. ui-lang.test.ts also checks the
// look menu, dynamic patterns and placeholders. Unknown labels render in English in the meantime.
import { readFileSync, readdirSync } from "node:fs";

const src = new URL("../src/", import.meta.url);
const read = (file) => JSON.parse(readFileSync(new URL(file, src), "utf8"));
const reference = Object.keys(read("ui-es.json"));
const gaps = {};
for (const file of readdirSync(src).filter(
  (f) => /^ui-[a-z]{2}(?:-[A-Z]{2})?\.json$/.test(f) && f !== "ui-es.json",
)) {
  const dict = read(file);
  gaps[file.slice(3, -5)] = reference.filter((key) => !dict[key]?.trim());
}
if (process.argv.includes("--json")) console.log(JSON.stringify(gaps, null, 2));
else
  for (const [lang, keys] of Object.entries(gaps)) {
    console.log(`${lang}: ${keys.length} missing`);
    for (const key of keys) console.log("  " + key);
  }
if (Object.values(gaps).some((keys) => keys.length)) process.exitCode = 1;
