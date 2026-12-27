import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nonIsolatedRunnerPath } from "./vitest/vitest.shared.config.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
let dir: string | undefined;

afterEach(() => {
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

describe("non-isolated runner", () => {
  it("resets modules after a fully skipped file and after a file that fails to load", () => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "openclaw-runner-"));
    // Without a cache vitest runs the largest file first, so the padding fixes the order.
    const write = (name: string, size: number, body: string) =>
      fs.writeFileSync(path.join(dir!, name), `${body}\n//${"x".repeat(size)}\n`);
    const dirty = `import { state } from "./state.ts";\nstate.touched = true;`;
    const fresh = `import { state } from "./state.ts";
test("sees fresh modules", () => expect(state.touched).toBe(false));`;
    fs.writeFileSync(path.join(dir, "state.ts"), "export const state = { touched: false };\n");
    write("a-skipped.test.ts", 4000, `${dirty}\ndescribe.skip("s", () => test("t", () => {}));`);
    write("b-after-skipped.test.ts", 3000, fresh);
    write("c-throws.test.ts", 2000, `${dirty}\nthrow new Error("fails to load");`);
    write("d-after-throws.test.ts", 1000, fresh);
    fs.writeFileSync(
      path.join(dir, "vitest.config.mjs"),
      `export default ${JSON.stringify({
        test: {
          globals: true,
          isolate: false,
          pool: "threads",
          maxWorkers: 1,
          runner: nonIsolatedRunnerPath,
        },
      })};\n`,
    );

    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, "node_modules/vitest/vitest.mjs"), "run", "--reporter=json"],
      {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: dir, OPENCLAW_VITEST_FILE_ORDER_LOG: `${dir}/order` },
      },
    );

    const order = fs.readFileSync(path.join(dir, "order"), "utf8");
    expect(order.match(/START .*\/(\w)-/g)?.map((line) => line.at(-2))).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    const report = JSON.parse(run.stdout) as {
      testResults: Array<{ name: string; status: string }>;
    };
    const status = Object.fromEntries(
      report.testResults.map((file) => [path.basename(file.name)[0], file.status]),
    );
    expect(status).toMatchObject({ b: "passed", c: "failed", d: "passed" });
  });
});
