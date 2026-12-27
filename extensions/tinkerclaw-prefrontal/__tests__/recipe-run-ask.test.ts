/**
 * prefrontal.recipe.run with askIfMissing, through the registered handler and with the real runner, plan store and value
 * store in a temp folder. Only the gateway (chat, memory and trail) and the worker processes are stand-ins.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsePlanMd, PlanStore } from "../plan-store.js";
import { createRecipeRpcs } from "../recipe-rpcs.js";
import { RecipeStore } from "../recipe-store.js";
import { createVarStore } from "../recipe-var-store.js";

const { callGateway, spawnWorker } = vi.hoisted(() => ({
  callGateway: vi.fn(),
  spawnWorker: vi.fn(),
}));
vi.mock("../../../src/gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => callGateway(...args),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: (...args: unknown[]) => spawnWorker(...args),
}));

const KEY = "agent:main:main";
const KIT = "globalcaos/sample";
const RUNNER_WAITS_MS = new Set([3_000, 500]);

describe("prefrontal.recipe.run with askIfMissing", () => {
  let home: string;
  let store: PlanStore;
  /** What the operator said a minute before the run. */
  let earlier: string[];
  /** What the operator will say once asked: one message at each look at the chat, then nothing until the time is up. */
  let replies: string[];
  /** The snippets a search of the memory finds. */
  let memory: string[];
  let trail: Array<{ kind: string; message: string }>;
  /** The task of every worker started, in order. */
  let tasks: string[];
  let planWhileAsking: string | undefined;

  const vars = () => createVarStore(path.join(home, "state"));
  const recipe = (params: string[], body: string) => {
    fs.mkdirSync(path.join(home, "recipes", "sample"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "recipes", "sample", "recipe.md"),
      ["---", 'slug: "sample"', "params:", ...params, "---", `### 1. Step 1\n${body}`].join("\n"),
    );
  };
  const run = (over: Record<string, unknown> = {}) =>
    createRecipeRpcs({
      store: new RecipeStore({ rootDir: path.join(home, "sandbox") }),
      baseUrl: "https://example.invalid",
      apiKey: null,
      recipeInstallSandbox: path.join(home, "sandbox"),
      ownRecipesDir: path.join(home, "recipes"),
      engramBaseDir: path.join(home, "engram"),
      planStore: store,
    })["prefrontal.recipe.run"]({
      kitRef: KIT,
      sessionKey: KEY,
      intent: "i",
      askIfMissing: true,
      ...over,
    });
  const asked = () => trail.filter((ev) => ev.kind === "missing-var");
  const filesWith = (text: string) =>
    fs
      .readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) => fs.readFileSync(file, "utf-8").includes(text));
  const archived = () => {
    const root = path.join(home, "plans", "archive");
    return fs
      .readdirSync(root, { recursive: true, encoding: "utf-8" })
      .filter((file) => file.endsWith(".md"))
      .map((file) => parsePlanMd(fs.readFileSync(path.join(root, file), "utf-8")).status);
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-run-ask-"));
    store = new PlanStore({ rootDir: path.join(home, "plans") });
    earlier = [];
    replies = [];
    memory = [];
    trail = [];
    tasks = [];
    planWhileAsking = undefined;
    vi.stubEnv("OPENCLAW_HOME", path.join(home, "state"));

    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(fn, RUNNER_WAITS_MS.has(ms ?? 0) ? 10 : ms)) as typeof setTimeout);
    const realNow = Date.now;
    let ahead = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + ahead);

    const messages: unknown[] = [];
    const said = (content: string, timestamp: number) =>
      messages.push({ role: "user", content, timestamp });
    callGateway.mockImplementation(
      async ({ method, params }: { method: string; params: { kind: string; message: string } }) => {
        if (method === "fork.prefrontal.trailEvent") {
          trail.push(params);
          return { ok: true };
        }
        if (method === "fork.memory.search") {
          return { ok: true, results: memory.map((snippet) => ({ snippet, score: 0.9 })) };
        }
        if (method !== "chat.history") {
          throw new Error(`no ${method} in this test`);
        }
        for (const content of earlier.splice(0)) {
          said(content, Date.now() - 60_000);
        }
        if (asked().length > 0) {
          planWhileAsking = (await store.get(KEY))?.status;
          const content = replies.shift();
          if (content === undefined) {
            ahead += 3_600_000;
          } else {
            said(content, Date.now());
          }
        }
        return { messages };
      },
    );
    spawnWorker.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: Object.assign(new EventEmitter(), { end: (task: string) => tasks.push(task) }),
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      void store.step({ sessionKey: KEY, stepIndex: 0, status: "done", note: "made" }).then(() => {
        child.stdout.emit("data", JSON.stringify({ ok: true, runId: "worker" }));
        child.emit("close", 0);
      });
      return child;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("asks for a missing required value and gives the answer to the worker", async () => {
    recipe(
      ['  target: { type: "string", required: true, description: "which site" }'],
      "{{target}}",
    );
    replies = ["example.org"];
    const result = await run();
    expect(result).toMatchObject({ ok: true, results: [{ status: "done", note: "made" }] });
    expect(asked()).toMatchObject([{ message: expect.stringContaining("target — which site") }]);
    expect(planWhileAsking).toBe("blocked-awaiting-input");
    expect(tasks).toEqual([expect.stringContaining("example.org")]);
    expect(archived()).toEqual(["done"]);
  });

  it("asks although the memory holds the value of another field", async () => {
    recipe(['  target: { type: "string", required: true }'], "write to {{target}}.");
    memory = ["backup_target: other.example", "target:\nowner: ops"];
    replies = ["example.org"];
    expect(await run()).toMatchObject({ ok: true });
    expect(asked()).toHaveLength(1);
    expect(tasks).toEqual([expect.stringContaining("write to example.org.")]);
  });

  it("refuses a given value that is wrong at once, although another one is missing", async () => {
    recipe(
      [
        '  port: { type: "number", required: true }',
        '  target: { type: "string", required: true }',
      ],
      "{{target}}:{{port}}",
    );
    const result = await run({ parameters: { port: "eighty" } });
    expect(result).toMatchObject({ ok: false, errorMessage: expect.stringMatching(/"port" must/) });
    expect(asked()).toEqual([]);
    expect(await store.get(KEY)).toBeNull();
  });

  it("checks an answer like a given value and uses its coerced form", async () => {
    recipe(['  topics: { type: "list<string>", required: true }'], "write about {{topics}}.");
    replies = ["tea, wine ,"];
    expect(await run()).toMatchObject({ ok: true });
    expect(tasks).toEqual([expect.stringContaining("write about tea,wine.")]);
  });

  it("takes a yes as the answer to a yes or no question", async () => {
    recipe(['  loud: { type: "boolean", required: true }'], "loud is {{loud}}");
    replies = ["Yes"];
    expect(await run()).toMatchObject({ ok: true });
    expect(tasks).toEqual([expect.stringContaining("loud is true")]);
  });

  it("ends the run on a wrong answer, and asks again the next time", async () => {
    recipe(['  port: { type: "number", required: true }'], "port {{port}}");
    replies = ["eighty"];
    expect(await run()).toMatchObject({
      ok: false,
      errorMessage: expect.stringMatching(/"port" must be a finite number/),
    });
    expect(tasks).toEqual([]);
    expect(archived()).toEqual(["aborted"]);
    trail = [];
    replies = ["8080"];
    expect(await run()).toMatchObject({ ok: true });
    expect(asked()).toHaveLength(1);
    expect(tasks).toEqual([expect.stringContaining("port 8080")]);
  });

  describe("for a secret", () => {
    const RAW = "pw-invented-1";
    const secret = (more = "") =>
      recipe([`  api_key: { type: "string", required: true, secret: true${more} }`], "{{api_key}}");

    it("gives the confirmed value to the worker, and shows it nowhere", async () => {
      secret();
      replies = [RAW, "yes"];
      const result = await run();
      expect(result).toMatchObject({ ok: true });
      expect(tasks).toEqual([expect.stringContaining(RAW)]);
      expect(JSON.stringify([result, trail])).not.toContain(RAW);
      expect(filesWith(RAW)).toEqual([vars().path]);
      expect(vars().isSecret(KIT, "api_key")).toBe(true);
    });

    it("does not take what was said before the question for the value or its confirmation", async () => {
      secret();
      earlier = ["ok", "run the sample recipe"];
      expect(await run()).toMatchObject({
        ok: false,
        errorMessage: expect.stringMatching(/missing required variable\(s\): api_key/),
      });
      expect(tasks).toEqual([]);
      expect(vars().readScope(KIT)).toEqual({});
    });

    it("counts a value nobody confirmed as missing", async () => {
      secret();
      replies = [RAW];
      const result = await run();
      expect(result).toMatchObject({
        ok: false,
        errorMessage: expect.stringMatching(/missing required variable\(s\): api_key/),
      });
      expect(tasks).toEqual([]);
      expect(JSON.stringify([result, trail])).not.toContain(RAW);
      expect(filesWith(RAW)).toEqual([]);
    });

    it("says that a confirmed value does not fit without showing or keeping it", async () => {
      secret(', pattern: "^key-"');
      replies = [RAW, "yes"];
      const result = await run();
      expect(result).toMatchObject({
        ok: false,
        errorMessage: expect.stringMatching(/"api_key" must match/),
      });
      expect(JSON.stringify([result, trail])).not.toContain(RAW);
      expect(filesWith(RAW)).toEqual([]);
    });

    it("says in the question that the value needs a confirmation", async () => {
      secret();
      await run();
      expect(asked()).toMatchObject([{ message: expect.stringMatching(/api_key.*confirm.*yes/) }]);
    });
  });
});
