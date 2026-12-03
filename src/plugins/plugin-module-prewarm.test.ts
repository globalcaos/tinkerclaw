import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  flushPluginModulePathsForTest,
  notePluginModuleRequired,
  prewarmPluginModules,
  readRecordedPluginModulePaths,
  resetPluginModulePrewarmForTest,
  resolvePluginModulePathsFile,
  startPluginModulePrewarm,
} from "./plugin-module-prewarm.js";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-prewarm-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  resetPluginModulePrewarmForTest();
  vi.useRealTimers();
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("plugin module prewarm", () => {
  it("imports in the recorded order, one per turn, skipping loaded, missing and failing paths", async () => {
    const order: string[] = [];
    let turns = 0;
    const r = await prewarmPluginModules({
      paths: ["/a/one.js", "/a/two.js", "/a/gone.js", "/a/bad.js", "/a/three.js"],
      alreadyLoaded: new Set(["/a/two.js"]),
      exists: (p) => p !== "/a/gone.js",
      importModule: async (url) => {
        order.push(url);
        if (url.endsWith("bad.js")) {
          throw new Error("syntax");
        }
      },
      yieldTurn: async () => {
        turns += 1;
      },
    });
    expect(order).toEqual(["file:///a/one.js", "file:///a/bad.js", "file:///a/three.js"]);
    expect(r).toMatchObject({ listed: 5, imported: 2, skipped: 2, failed: 1 });
    expect(turns).toBe(3);
  });

  it("Node contract the prewarm relies on: import() first, require() later gets the same module", () => {
    // Plain Node in a child process, as the gateway runs dist/: vitest and tsx both route import()
    // or require() through their own loaders, which would evaluate the module twice.
    const dir = tmp();
    const file = path.join(dir, "plugin.mjs");
    fs.writeFileSync(
      file,
      "globalThis.__prewarmEvals = (globalThis.__prewarmEvals ?? 0) + 1;\nexport const id = 'p';\n",
    );
    const script = path.join(dir, "child.mjs");
    fs.writeFileSync(
      script,
      [
        'import { createRequire } from "node:module";',
        'import { pathToFileURL } from "node:url";',
        `const file = ${JSON.stringify(file)};`,
        "const imported = await import(pathToFileURL(file).href);",
        "const required = createRequire(import.meta.url)(file);",
        "console.log(JSON.stringify({ same: imported === required, id: required.id, evals: globalThis.__prewarmEvals }));",
      ].join("\n"),
    );
    const out = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout.trim())).toEqual({ same: true, id: "p", evals: 1 });
  });

  it("records the loader's requires for the next start and reads the previous list first", async () => {
    const state = tmp();
    const file = resolvePluginModulePathsFile(state);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, paths: ["/old/a.js"] }));
    vi.useFakeTimers();
    const log = { info: vi.fn() };
    startPluginModulePrewarm({
      log,
      stateDir: state,
      delayMs: 100_000,
      env: { OPENCLAW_PLUGIN_MODULE_PREWARM: "1" },
    });
    notePluginModuleRequired("/new/b.js");
    notePluginModuleRequired("/new/c.js");
    notePluginModuleRequired("/new/b.js");
    flushPluginModulePathsForTest();
    expect(readRecordedPluginModulePaths(file)).toEqual(["/new/b.js", "/new/c.js"]);
    // The previous list (/old/a.js, gone) is what the delayed prewarm imports.
    await vi.advanceTimersByTimeAsync(100_000);
    vi.useRealTimers();
    await new Promise((r) => setImmediate(r));
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("imported 0 of 1 plugin module(s)"),
    );
  });

  it("does nothing when switched off, and records nothing before the gateway enables it", () => {
    const state = tmp();
    notePluginModuleRequired("/x.js");
    startPluginModulePrewarm({
      log: { info: vi.fn() },
      stateDir: state,
      env: { OPENCLAW_PLUGIN_MODULE_PREWARM: "0" },
    });
    notePluginModuleRequired("/y.js");
    flushPluginModulePathsForTest();
    expect(fs.existsSync(resolvePluginModulePathsFile(state))).toBe(false);
  });

  it("ignores a list in an unknown shape", () => {
    const state = tmp();
    const file = resolvePluginModulePathsFile(state);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 2, paths: ["/a.js"] }));
    expect(readRecordedPluginModulePaths(file)).toEqual([]);
    fs.writeFileSync(file, "{not json");
    expect(readRecordedPluginModulePaths(file)).toEqual([]);
  });
});
