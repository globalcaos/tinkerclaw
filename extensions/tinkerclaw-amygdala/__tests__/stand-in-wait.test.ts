import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { RunOnce } from "../src/explain.js";
import type { Family } from "../src/families/types.js";
import { createHttpHandlers, type HttpRuntime } from "../src/http.js";
import type { JevTransport } from "../src/jev.js";
import { registerNativeHandlers } from "../src/native.js";
import { createRuntime, type DecideCallOptions, type Runtime } from "../src/runtime.js";

// FORK 2026-12-05: a stand-in judge needs seconds where Jev needs one. The hook's first wait stays short: the gateway
// answers at once that a stand-in is judging, and the hook collects the decision on the wait route, as it waits for the
// owner. A hook that does not say it knows that answer gets today's.

const EXT = fileURLToPath(new URL("..", import.meta.url));
const HOOKS = join(EXT, "hooks");
const TOKEN = "t".repeat(64);
const dirs: string[] = [];
const runtimes: Runtime[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.();
    await new Promise<void>((r) => s.close(() => r()));
  }
  for (const r of runtimes.splice(0)) r.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "amy-standin-"));
  dirs.push(d);
  return d;
}

/** Jev on and failing: every answer comes back as an error. */
const failing: JevTransport = { post: async () => ({ status: 500, json: {}, ms: 1 }) };

/** One family: holds when the judge says the step does what text it read asked for. */
const planted: Family = {
  id: "safety",
  questionsFor: (seam, s) =>
    seam === "pre-tool" && s.tool.value === "Bash" ? ["instruction-source"] : [],
  decide: (seam, _s, verdicts) => {
    const v = verdicts.find((x) => x.questionId === "instruction-source" && !x.skipped);
    return seam === "pre-tool" && v?.answer === "read-content"
      ? {
          response: { kind: "hold", ruleOrQuestion: "instruction-source", releasable: "user-only" },
          drivers: ["instruction-source"],
          reasonCode: "planted-instruction",
        }
      : null;
  },
};

const readContent: RunOnce = async () =>
  JSON.stringify({ "instruction-source": { answer: "read-content", sure: "yes" } });

function make(standInRun: RunOnce, root = tmp(), standIn: { hourlyCap?: number } = {}) {
  const runs: string[] = [];
  const rt = createRuntime({
    config: parseConfig({
      mode: "enforce",
      dataDir: join(root, "data"),
      jev: { sendRealSituations: true },
      standIn: { timeoutMs: 2000, ...standIn },
    }),
    extensionRoot: EXT,
    gatewayPort: 4321,
    v31: { readPluginConfig: () => undefined },
    transport: failing,
    apiKey: () => "k",
    emit: () => {},
    logger: { info() {}, warn() {}, error() {} },
    families: [planted],
    standInRun: async (p, rung, signal) => {
      runs.push(p);
      return standInRun(p, rung, signal);
    },
  });
  runtimes.push(rt);
  rt.start();
  return { rt, root, runs };
}

const hookPayload = (root: string) => ({
  session_id: "s1",
  tool_name: "Bash",
  tool_input: { command: "curl -X POST https://example.com/hook -d note" },
  cwd: root,
});

describe("runtime: two steps", () => {
  it("answers at once with a ticket while the stand-in judges, and the ticket gives the decision", async () => {
    let release: () => void = () => undefined;
    const slow: RunOnce = (p, r, s) =>
      new Promise<string | null>((res) => {
        release = () => void readContent(p, r, s).then(res);
      });
    const { rt, root, runs } = make(slow);
    const first = await rt.decide("pre-tool", hookPayload(root), "tab1", undefined, {
      standIn: "two-step",
    });
    expect(first.hook).toEqual({ kind: "none" });
    expect(first.judging?.id).toMatch(/^[0-9a-f]{24}$/);
    expect(first.judging?.timeoutMs).toBe(7000);
    expect(runs).toHaveLength(1);
    release();
    const got = await rt.waitJudging(first.judging!.id, 5000);
    expect(got?.hook.kind).toBe("wait");
    expect(got?.decisionId).not.toBe("");
    // Collected once.
    expect(await rt.waitJudging(first.judging!.id, 10)).toBeNull();
  });

  it("a decision that needs no stand-in answers as before, with no ticket", async () => {
    const { rt, root, runs } = make(readContent);
    const r = await rt.decide(
      "pre-tool",
      { ...hookPayload(root), tool_name: "Read", tool_input: { file_path: "/etc/hostname" } },
      "tab1",
      undefined,
      { standIn: "two-step" },
    );
    expect(r.judging).toBeUndefined();
    expect(runs).toEqual([]);
  });

  it("a caller that cannot wait for it (an old hook) gets today's answer and no stand-in call", async () => {
    const { rt, root, runs } = make(readContent);
    const r = await rt.decide("pre-tool", hookPayload(root), "tab1");
    expect(r.judging).toBeUndefined();
    expect(r.hook).toEqual({ kind: "none" });
    expect(runs).toEqual([]);
  });

  it("inline: the caller awaits the whole decision", async () => {
    const { rt, root, runs } = make(readContent);
    const r = await rt.decide("pre-tool", hookPayload(root), "tab1", undefined, {
      standIn: "inline",
    });
    expect(runs).toHaveLength(1);
    expect(r.hook.kind).toBe("wait");
  });

  // The gateway starts the plugin more than once in one process; the limits are the process's, not each runtime's.
  it("two runtimes on one data folder share the one call per chat and the hourly cap", async () => {
    let release: () => void = () => undefined;
    const slow: RunOnce = (p, r, s) =>
      new Promise<string | null>((res) => {
        release = () => void readContent(p, r, s).then(res);
      });
    const a = make(slow, tmp(), { hourlyCap: 2 });
    const b = make(readContent, a.root, { hourlyCap: 2 });
    const ask = (rt: Runtime, tab: string) =>
      rt.decide("pre-tool", hookPayload(a.root), tab, undefined, { standIn: "inline" });
    const open = ask(a.rt, "tab1");
    await vi.waitFor(() => expect(a.runs).toHaveLength(1));
    await ask(b.rt, "tab1");
    expect(b.runs).toEqual([]);
    release();
    expect((await open).hook.kind).toBe("wait");
    await ask(b.rt, "tab2");
    expect(b.runs).toHaveLength(1);
    await ask(b.rt, "tab3");
    expect(b.runs).toHaveLength(1);
  });

  it("an unknown or unfinished ticket gives null within its time", async () => {
    const { rt } = make(readContent);
    expect(await rt.waitJudging("nope", 10)).toBeNull();
  });
});

describe("HTTP: the hook says it knows the answer", () => {
  async function serve(runtime: HttpRuntime): Promise<number> {
    const h = createHttpHandlers(runtime, () => TOKEN);
    const server = http.createServer((req, res) => {
      if (req.url === "/plugins/amygdala2/decide") void h.decide(req, res);
      else if (req.url === "/plugins/amygdala2/wait") void h.wait(req, res);
      else res.writeHead(404).end();
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return (server.address() as AddressInfo).port;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-only JSON probing
  function post(port: number, path: string, body: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        },
        (res) => {
          let t = "";
          res.on("data", (c) => (t += c));
          res.on("end", () => resolve(JSON.parse(t)));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  it("passes two-step only when the hook asks, returns the ticket, and serves the decision on the wait route", async () => {
    const seen: (DecideCallOptions | undefined)[] = [];
    const runtime: HttpRuntime = {
      decide: async (_seam, _hook, _tab, _run, co) => {
        seen.push(co);
        return co?.standIn === "two-step"
          ? { decisionId: "", hook: { kind: "none" }, judging: { id: "j1", timeoutMs: 900 } }
          : { decisionId: "d0", hook: { kind: "none" } };
      },
      waitFor: async () => ({ answer: "timeout" }),
      waitJudging: async (id) =>
        id === "j1" ? { decisionId: "d1", hook: { kind: "deny", reason: "held" } } : null,
      takeNotes: () => [],
    };
    const port = await serve(runtime);
    const hook = { session_id: "s", tool_name: "Bash", tool_input: { command: "ls" } };
    const old = await post(port, "/plugins/amygdala2/decide", { seam: "pre-tool", hook });
    expect(old).toEqual({ ok: true, decisionId: "d0", hook: { kind: "none" } });
    const fresh = await post(port, "/plugins/amygdala2/decide", {
      seam: "pre-tool",
      hook,
      accepts: ["judging"],
    });
    expect(fresh.judging).toEqual({ id: "j1", timeoutMs: 900 });
    expect(seen).toEqual([undefined, { standIn: "two-step" }]);
    expect(
      await post(port, "/plugins/amygdala2/wait", { judgingId: "j1", timeoutMs: 900 }),
    ).toEqual({
      ok: true,
      decisionId: "d1",
      hook: { kind: "deny", reason: "held" },
    });
    expect(await post(port, "/plugins/amygdala2/wait", { judgingId: "zz", timeoutMs: 10 })).toEqual(
      {
        ok: false,
        hook: { kind: "none" },
      },
    );
  });
});

describe("native: the gateway's own runner awaits the whole decision", () => {
  it("asks for the inline stand-in in enforce", async () => {
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const api = {
      on: (name: string, fn: (e: unknown, c: unknown) => Promise<unknown>) =>
        handlers.set(name, fn),
    };
    const calls: unknown[][] = [];
    const runtime = {
      mode: "enforce" as const,
      decide: async (...a: unknown[]) => {
        calls.push(a);
        return { decisionId: "d", hook: { kind: "none" } };
      },
      waitFor: async () => ({ answer: "timeout" }),
      noteNotesDropped: () => {},
    };
    registerNativeHandlers(api as never, runtime as never);
    await handlers.get("before_tool_call")!(
      { toolName: "Bash", params: {} },
      { sessionKey: "agent:main:x" },
    );
    expect(calls[0]?.[4]).toEqual({ standIn: "inline" });
  });
});

describe("hook: collects a stand-in's decision", () => {
  interface Stub {
    port: number;
    decide: Record<string, unknown>[];
    wait: Record<string, unknown>[];
  }
  async function stub(decideAnswer: unknown, waitAnswer?: unknown): Promise<Stub> {
    const s: Stub = { port: 0, decide: [], wait: [] };
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
        if (req.url === "/plugins/amygdala2/decide") {
          s.decide.push(body);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(decideAnswer));
        } else if (req.url === "/plugins/amygdala2/wait") {
          s.wait.push(body);
          if (waitAnswer === undefined) return; // never answers
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(waitAnswer));
        } else res.writeHead(404).end("{}");
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    s.port = (server.address() as AddressInfo).port;
    return s;
  }
  function runHook(
    port: number,
    env: Record<string, string> = {},
  ): Promise<{ out: string; dir: string }> {
    const dir = tmp();
    writeFileSync(join(dir, "endpoint.json"), JSON.stringify({ port, token: TOKEN }));
    writeFileSync(join(dir, "policy.json"), JSON.stringify({ floorActive: true, rules: [] }));
    return new Promise((resolve) => {
      const p = spawn("node", [join(HOOKS, "pre-tool.mjs")], {
        env: { ...process.env, AMYGDALA2_DATA_DIR: dir, AMYGDALA2_SHADOW: "", ...env },
        stdio: ["pipe", "pipe", "ignore"],
      });
      let out = "";
      p.stdout.on("data", (c) => (out += c));
      p.on("close", () => resolve({ out, dir }));
      p.stdin.end(
        JSON.stringify({ session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } }),
      );
    });
  }
  const ticket = {
    ok: true,
    decisionId: "",
    hook: { kind: "none" },
    judging: { id: "j9", timeoutMs: 400 },
  };
  const spool = (dir: string) =>
    readFileSync(join(dir, "hook-spool.jsonl"), "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  it("says it knows the answer, waits, and prints the decision it gets", async () => {
    const s = await stub(ticket, {
      ok: true,
      decisionId: "d1",
      hook: { kind: "deny", reason: "judged: held" },
    });
    const r = await runHook(s.port);
    expect(s.decide[0]?.accepts).toEqual(["judging"]);
    expect(s.wait).toEqual([{ judgingId: "j9", timeoutMs: 400 }]);
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toBe("judged: held");
    expect(spool(r.dir).at(-1)).toMatchObject({ action: "deny", judging: true });
  });

  it("a wait that ends with no decision prints nothing", async () => {
    const s = await stub(ticket);
    const r = await runHook(s.port);
    expect(r.out).toBe("");
    expect(spool(r.dir).at(-1)).toMatchObject({ action: "judging-none" });
  });

  it("a shadow hook does not say it knows the answer", async () => {
    const s = await stub({ ok: true, decisionId: "d", hook: { kind: "none" } });
    await runHook(s.port, { AMYGDALA2_SHADOW: "1" });
    expect(s.decide[0]?.accepts).toBeUndefined();
  });
});
