// FORK 2026-11-29: the CC-experience store is loaded in the background before the first prompt needs it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tr-prewarm-"));
const prevHome = process.env.HOME;
afterAll(() => {
  if (prevHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = prevHome;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe("total-recall CC-store prewarm", () => {
  it("loads the store in the background through the side-run governor, so the first prompt does not", async () => {
    // The plugin resolves its engram dir from the home directory when the module loads.
    process.env.HOME = home;
    const file = path.join(home, ".openclaw", "engram", "events", "cc-experience.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const ev = (n: number) =>
      JSON.stringify({
        id: `E${n}`,
        timestamp: "2026-11-28T20:00:00.000Z",
        turnId: n,
        sessionKey: "cc-experience",
        kind: "system_event",
        content: `learned ${n}`,
        tokens: 5,
      });
    fs.writeFileSync(file, `${[1, 2, 3].map(ev).join("\n")}\n`);
    process.env.OPENCLAW_TOTAL_RECALL_PREWARM_MS = "20";
    vi.resetModules();
    const { __testing } = await import("../../../src/infra/side-run-governor.js");
    __testing.reset({ readFiles: () => ({}) });
    const { sideRunSnapshot } = await import("openclaw/plugin-sdk/fork-side-runs");
    const mod = await import("../index.js");
    const logs: string[] = [];
    const noop = () => undefined;
    const base: Record<string, unknown> = {
      id: "tinkerclaw-total-recall",
      config: {},
      pluginConfig: {},
      logger: {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(m),
        debug: noop,
        error: noop,
      },
      on: noop,
    };
    const api = new Proxy(base, {
      get: (t, k) => (k in t ? t[k as string] : k === "then" ? undefined : noop),
    });
    (mod.default as unknown as { register: (a: unknown) => void }).register(api);
    await vi.waitFor(() => expect(logs.some((l) => l.includes("prewarmed events=3"))).toBe(true), {
      timeout: 2000,
    });
    expect(sideRunSnapshot().kinds.prewarm).toMatchObject({ requested: 1, granted: 1 });
    process.env.OPENCLAW_TOTAL_RECALL_PREWARM_MS = "0";
  });
});
