import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { attributeWatcher, fsWatchersReport, installFsWatcherAccounting } from "./fs-watchers.js";

describe("fs watcher accounting", () => {
  it("names the first caller outside node_modules and the package it went through", () => {
    const stack = [
      "Error",
      "    at watch (/srv/app/extensions/tinkerclaw-diag/src/fs-watchers.ts:90:20)",
      "    at node:internal/fs/watchers:10:3",
      "    at NodeFsHandler._watchWithNodeFs (/srv/app/node_modules/chokidar/handler.js:153:21)",
      "    at GitCache.start (file:///srv/app/dist/extensions/tinkerclaw-amygdala/index.js:812:9)",
    ].join("\n");
    expect(attributeWatcher(stack, "tinkerclaw-diag")).toEqual({
      owner: "tinkerclaw-amygdala/index.js:812",
      via: "chokidar",
    });
  });

  it("names the gateway itself when it is installed from npm", () => {
    const lib = "/usr/lib/node_modules/openclaw";
    const stack = [
      "Error",
      "    at watch (/home/u/.openclaw/extensions/tinkerclaw-diag/dist/index.js:90:20)",
      `    at NodeFsHandler._watch (${lib}/node_modules/chokidar/handler.js:153:21)`,
      `    at startReloader (file://${lib}/dist/server-AbCd1234.js:812:9)`,
    ].join("\n");
    expect(attributeWatcher(stack, "tinkerclaw-diag")).toEqual({
      owner: "dist/server-AbCd1234.js:812",
      via: "chokidar",
    });
  });

  it("counts a watcher while it is open, by its owner, and forgets it once closed", async () => {
    installFsWatcherAccounting();
    expect(installFsWatcherAccounting()).toBe(false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diag-watch-"));
    try {
      const before = fsWatchersReport();
      const watcher = fs.watch(dir, () => undefined);
      const open = fsWatchersReport();
      expect(open.tracking).toBe(true);
      expect(open.live).toBe(before.live + 1);
      expect(open.fs_event_handles).toBeGreaterThanOrEqual(1);
      const mine = open.by_owner.find((row) => row.sample === dir);
      expect(mine?.owner).toMatch(/fs-watchers\.test\.ts:\d+$/);
      watcher.close();
      await new Promise((resolve) => setImmediate(resolve));
      const closed = fsWatchersReport();
      expect(closed.live).toBe(before.live);
      expect(closed.closed).toBe(before.closed + 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
