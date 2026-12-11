import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { createEfficiencyFamily } from "../src/families/efficiency.js";
import type { FamilyDeps } from "../src/families/util.js";
import type { JevTransport } from "../src/jev.js";
import { createRuntime, type Runtime } from "../src/runtime.js";

const EXT = fileURLToPath(new URL("..", import.meta.url));
const SESSION = "agent:main:cron:nightly:run:1";
const T0 = 1_700_000_000_000;

const dirs: string[] = [];
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The judge says "nothing new" whenever it is asked, the worst case for a false stop. */
function nothingNew(calls: string[]): JevTransport {
  return {
    async post() {
      calls.push("asked");
      return {
        status: 200,
        json: { answers: { "progress-made": { type: "score", score: 0, confidence: 0.9 } } },
        ms: 5,
      };
    },
  };
}

function make(dataDir: string, clock: { t: number }, calls: string[]) {
  const rt = createRuntime({
    config: parseConfig({
      mode: "enforce",
      dataDir,
      jev: { sendRealSituations: true },
      hooks: { enabled: false },
    }),
    extensionRoot: EXT,
    gatewayPort: 4321,
    v31: { readPluginConfig: () => undefined, settingsPath: join(dataDir, "v31.json") },
    transport: nothingNew(calls),
    apiKey: () => "k",
    jevOn: () => true,
    emit: () => {},
    now: () => clock.t,
    logger: { info() {}, warn() {}, error() {} },
    families: [createEfficiencyFamily({} as FamilyDeps)],
  });
  rt.start();
  runtimes.push(rt);
  return rt;
}

function setup(n = 1) {
  const root = mkdtempSync(join(tmpdir(), "amy-step-"));
  dirs.push(root);
  const clock = { t: T0 };
  const calls: string[] = [];
  const rts = Array.from({ length: n }, () => make(join(root, "data"), clock, calls));
  return { rts, clock, calls };
}

const search = (id: string) => ({
  session_id: SESSION,
  tool_name: "firecrawl_search",
  tool_use_id: id,
  tool_input: { query: id },
});
const noKey = { is_error: true, error: "needs an API key" };
const read = (id: string) => ({
  session_id: SESSION,
  tool_name: "read",
  tool_use_id: id,
  tool_input: { path: "/w/a.md" },
});

describe("a futility stop needs a loop, not one step that failed five ways", () => {
  it("five failed calls of one step and a slow success: the next steps run", async () => {
    const { rts, clock, calls } = setup();
    const [rt] = rts;
    for (let i = 0; i < 5; i++) await rt.decide("pre-tool", search(`c${i}`));
    await rt.decide("pre-tool", read("job"));
    for (let i = 0; i < 5; i++) {
      clock.t = T0 + 200 + i * 30;
      await rt.decide("post-tool", { ...search(`c${i}`), tool_response: noKey });
    }
    clock.t = T0 + 10_000;
    await rt.decide("post-tool", { ...read("job"), tool_response: { stdout: "done" } });
    clock.t = T0 + 12_000;
    const next = await rt.decide("pre-tool", read("next"));
    expect(next.hook.kind).toBe("none");
    expect(calls).toEqual([]);
  });

  it("five failed calls of one step and nothing else in flight: the next step runs", async () => {
    const { rts, clock } = setup();
    const [rt] = rts;
    for (let i = 0; i < 5; i++) await rt.decide("pre-tool", search(`c${i}`));
    for (let i = 0; i < 5; i++) {
      clock.t = T0 + 200 + i * 30;
      await rt.decide("post-tool", { ...search(`c${i}`), tool_response: noKey });
    }
    clock.t = T0 + 12_000;
    expect((await rt.decide("pre-tool", read("next"))).hook.kind).toBe("none");
  });

  it("the runner took the same step's calls one by one: the next step runs", async () => {
    const { rts, clock } = setup();
    const [rt] = rts;
    for (let i = 0; i < 5; i++) {
      clock.t = T0 + i * 40;
      await rt.decide("pre-tool", search(`c${i}`));
      clock.t = T0 + i * 40 + 20;
      await rt.decide("post-tool", { ...search(`c${i}`), tool_response: noKey });
    }
    clock.t = T0 + 12_000;
    expect((await rt.decide("pre-tool", read("next"))).hook.kind).toBe("none");
  });

  it("holds when pre-tool and post-tool reach different runtimes, as they do in the gateway", async () => {
    const { rts, clock } = setup(2);
    const [pre, post] = rts;
    for (let i = 0; i < 5; i++) await pre.decide("pre-tool", search(`c${i}`));
    for (let i = 0; i < 5; i++) {
      clock.t = T0 + 200 + i * 30;
      await post.decide("post-tool", { ...search(`c${i}`), tool_response: noKey });
    }
    clock.t = T0 + 12_000;
    for (const rt of rts) {
      expect((await rt.decide("pre-tool", read("next"))).hook.kind).toBe("none");
    }
  });

  // 2026-12-04: the second warning reaches the agent as words; the next tool stays on.
  const told = { kind: "context", text: expect.stringContaining("The same error again") };

  it("a real loop, one failed call per step, is told to the agent, and the next tool still runs", async () => {
    const { rts, clock } = setup();
    const [rt] = rts;
    let last;
    for (let step = 0; step < 4; step++) {
      clock.t = T0 + step * 2_000;
      expect((await rt.decide("pre-tool", search(`s${step}`))).hook.kind).toBe("none");
      clock.t += 200;
      last = await rt.decide("post-tool", { ...search(`s${step}`), tool_response: noKey });
    }
    expect(last?.hook).toMatchObject(told);
    clock.t = T0 + 10_000;
    expect((await rt.decide("pre-tool", read("next"))).hook.kind).toBe("none");
  });

  it("a real loop of batches is told too, one count per step", async () => {
    const { rts, clock } = setup();
    const [rt] = rts;
    const heard: unknown[] = [];
    for (let step = 0; step < 4; step++) {
      clock.t = T0 + step * 2_000;
      for (let i = 0; i < 3; i++) await rt.decide("pre-tool", search(`s${step}c${i}`));
      clock.t += 200;
      for (let i = 0; i < 3; i++) {
        const r = await rt.decide("post-tool", {
          ...search(`s${step}c${i}`),
          tool_response: noKey,
        });
        if (r.hook.kind !== "none") heard.push(r.hook);
      }
    }
    expect(heard).toContainEqual(expect.objectContaining(told));
    clock.t = T0 + 10_000;
    expect((await rt.decide("pre-tool", read("next"))).hook.kind).toBe("none");
  });
});
