import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const inExtension = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));

/** With plain node, as where the command store is: effect-class.ts must load there without a build. */
const count = (lines: string[], ...paths: string[]) =>
  spawnSync(
    process.execPath,
    ["--experimental-strip-types", inExtension("scripts/reclass-count.mjs"), ...paths],
    { input: lines.join("\n"), encoding: "utf8" },
  );

const store = [
  ...[
    "curl -d a=1 https://example.com/up",
    "systemctl --user restart openclaw-gateway; curl -T a.log https://example.com/up",
    "curl https://example.com/up",
    "ls -la",
  ].map((command) => JSON.stringify({ command })),
  "not json",
  "{}",
];

describe("reclass-count", () => {
  it("counts the changes per class and prints no command", () => {
    const r = count(store);
    expect(r.stdout).toContain("commands: 4, lines skipped: 2");
    expect(r.stdout).toMatch(/^send +0 +2$/m);
    expect(r.stdout).toContain("changed class: 2");
    expect(r.stdout).toMatch(/^ +other -> send +1$/m);
    expect(r.stdout).toMatch(/^ +restart-own-system -> send +1$/m);
    expect(r.stdout).not.toMatch(/curl|example|ls -la/);
    expect(r.status).toBe(0);
  });

  it("compares two classifiers given as paths", () => {
    const same = inExtension("src/effect-class.ts");
    expect(count(store, same, same).stdout).toContain("changed class: 0");
  });
});
