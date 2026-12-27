// The operator scripts under scripts/: the live question check with its invented cases, and the token economy report.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { refreshJevNow } from "openclaw/plugin-sdk/fork-jev";
import type { EnhancementCard } from "openclaw/plugin-sdk/fork-thalamus";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadQuestions } from "../src/reads/questions.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { CARDS, padCards, TASKS } = (await import(join(root, "scripts/live-jev-cases.mjs"))) as {
  CARDS: EnhancementCard[];
  padCards: (cards: EnhancementCard[], size: number) => EnhancementCard[];
  TASKS: Array<{ id: string; kind: string }>;
};

describe("the live question cases", () => {
  it("expect the kinds of work the question names today: health and security have their own", () => {
    const kinds = loadQuestions(join(root, "questions")).task.find(
      (q) => q.id === "route-work-kind",
    )!.criteria as Record<string, string>;
    for (const t of TASKS) expect(Object.keys(kinds), t.id).toContain(t.kind);
    const kindOf = Object.fromEntries(TASKS.map((t) => [t.id, t.kind]));
    // Doses, medicines and a blood test; an injection review and a scan for open ports.
    expect([kindOf.t22, kindOf.t23, kindOf.t24]).toEqual(["health", "health", "health"]);
    expect([kindOf.t25, kindOf.t26]).toEqual(["security", "security"]);
  });

  it("pad the registry to the size asked for, or say it cannot be done", () => {
    const padded = padCards(CARDS, 210);
    expect(new Set(padded.map((c) => c.id)).size).toBe(210);
    expect(padCards(CARDS, 0)).toEqual(CARDS);
    expect(() => padCards(CARDS, 500)).toThrow(/500 were asked for/);
  });
});

describe("the live question check", () => {
  type Question = { type: string; criteria: unknown };
  type Answer = Record<string, unknown>;
  const argv = process.argv;
  let out: string;
  let runs = 0;
  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), "thalamus-live-"));
    // An invented key and an empty home: no real key is read, and the answers come from this file.
    vi.stubEnv("TYPESAFE_API_KEY", "synthetic");
    vi.stubEnv("HOME", out);
    refreshJevNow();
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.argv = [argv[0]!, "live-jev.mjs", out];
  });
  afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    refreshJevNow();
    rmSync(out, { recursive: true, force: true });
  });

  /** A sure answer: the first option, or a level. */
  const sure = (q: Question): Answer => {
    if (q.type !== "choice") return { [q.type]: 1, confidence: 0.9 };
    const first = Object.keys(q.criteria as object)[0]!;
    return { choice: first, probabilities: { [first]: 0.9 }, confidence: 0.9 };
  };
  /** One whole run of the script. `reply` changes the n-th request (from 1); without it every answer is a sure one. */
  const run = async (
    reply: (n: number, ids: string[]) => { status?: number; tokens?: number; over?: Answer },
  ) => {
    let n = 0;
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const { questions } = JSON.parse(init.body) as { questions: Record<string, Question> };
      const r = reply(++n, Object.keys(questions));
      const answers = Object.fromEntries(
        Object.entries(questions).map(([id, q]) => [id, { ...sure(q), ...r.over }]),
      );
      return new Response(JSON.stringify({ answers, usage: { input_tokens: r.tokens ?? 1 } }), {
        status: r.status ?? 200,
      });
    });
    runs += 1; // a fresh copy of the script each time
    await import(`${join(root, "scripts/live-jev.mjs")}?run=${runs}`);
    return JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
  };

  it("counts a task nobody answered, and a fit that was not sure enough, as fallen back", async () => {
    let fits = 0;
    const report = await run((n, ids) => {
      if (n === 1) return { status: 500 };
      return ids[0]!.startsWith("enh-fit-") && ++fits > 1 ? { over: { confidence: 0.1 } } : {};
    });
    const asked = TASKS.filter((t) => t.kind).length;
    expect(report.task.kind).toMatchObject({
      n: asked,
      fellBack: Math.round(1000 / asked) / 10,
    });
    expect(fits).toBeGreaterThan(1);
    expect(report.enhancement.fitKind).toMatchObject({
      n: fits,
      actedOn: Math.round(1000 / fits) / 10,
    });
  });

  it("gives a case whose request never left no answers, not those of the case before", async () => {
    // The first answer costs more than the whole run may.
    const report = await run(() => ({ tokens: 50_000_000 }));
    expect(report.spend.stoppedAtCap).toBe(true);
    const rows = report.rows.task as Array<{ case: string; usedJev: boolean; rawAnswer?: unknown }>;
    const second = rows.filter((r) => r.case === TASKS[1]!.id);
    expect(second.length).toBeGreaterThan(0);
    for (const r of second) expect(r).toMatchObject({ usedJev: false });
    expect(second.filter((r) => r.rawAnswer !== undefined)).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("the economy report", () => {
  let home: string;
  let sessions: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "thalamus-economy-"));
    sessions = join(home, ".openclaw/agents/main/sessions");
    mkdirSync(sessions, { recursive: true });
    // A journalctl that writes down what it was asked.
    mkdirSync(join(home, "bin"));
    writeFileSync(
      join(home, "bin/journalctl"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(home, "asked")}"\necho "[thalamus-phase] held"\n`,
    );
    chmodSync(join(home, "bin/journalctl"), 0o755);
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const T0 = Date.now() - 3_600_000;
  const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
  const call = (sec: number, model: string, message: Record<string, unknown> = {}) => ({
    timestamp: at(sec),
    message: {
      role: "assistant",
      provider: "claude-code",
      model,
      usage: { input: 20_000, output: 10, cacheRead: 0, cacheWrite: 0 },
      ...message,
    },
  });
  const file = (name: string, rows: unknown[]) =>
    writeFileSync(join(sessions, name), rows.map((r) => JSON.stringify(r)).join("\n"));
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [join(root, "scripts/thalamus-economy-report.mjs"), "--json", ...args],
      { encoding: "utf8", env: { HOME: home, PATH: join(home, "bin"), TZ: "Asia/Tokyo" } },
    );

  it("counts a switch that follows a copied call, once, and two calls that only the row dates apart", () => {
    const a = call(0, "model-a", { timestamp: T0 });
    const b = call(60, "model-b", { timestamp: T0 + 60_000 });
    file("1.jsonl", [a]);
    file("2.jsonl", [a, b]); // a checkpoint copy that went on
    file("3.jsonl", [a, b]);
    file("4.jsonl", [call(100, "model-c"), call(200, "model-c")]);
    const r = run();
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout).summary.window).toMatchObject({ calls: 4, warmSwitches: 1 });
  });

  it("reads past a prompt with no content", () => {
    file("1.jsonl", [{ timestamp: at(0), message: { role: "user" } }, call(1, "model-a")]);
    const r = run();
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout).summary.window).toMatchObject({ prompts: 1, calls: 1 });
  });

  it("asks the journal from the cut itself, wherever the machine is", () => {
    const r = run("--cut", "2026-12-01T10:00:00Z");
    expect(r.stderr).toBe("");
    const asked = readFileSync(join(home, "asked"), "utf8").split("\n");
    expect(asked[asked.indexOf("--since") + 1]).toBe(
      `@${Date.parse("2026-12-01T10:00:00Z") / 1000}`,
    );
    expect(JSON.parse(r.stdout).holds).toEqual({ held: 1, since: "2026-12-01T10:00:00.000Z" });
  });

  it("a flag it cannot read is a usage line, not a stack trace", () => {
    for (const bad of [["--cut", "not-a-date"], ["--days", "foo"], ["--days"], ["--cut"]]) {
      const r = run(...bad);
      expect(r.status, bad.join(" ")).toBe(2);
      expect(r.stderr).toMatch(/^usage: /);
      expect(r.stdout).toBe("");
    }
  });
});
