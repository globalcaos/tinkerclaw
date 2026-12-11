/**
 * The forensic run keeps every call whole and every piece once (bug id `forensic-run-rewrite`, 2026-12-03).
 * The old store wrote the whole conversation again for each call: a chat of 129 calls was a 268 MB file holding 5 MB of
 * different messages, rewritten twice per turn from memory, and the gateway that held it was killed for its size.
 * Since 2026-12-09 (bug id `forensic-run-whole-reads`) the run is a log that only grows, read back by range.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scanRunFile } from "./run-store.js";

const SK = "agent:main:tinker:t";
let stateDir = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "forensic-store-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  vi.resetModules();
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.resetModules();
});

const dir = () => path.join(stateDir, "forensic-sessions");
const file = () => path.join(dir(), "forensic-agent_main_tinker_t.json");

const PROMPT = Array.from(
  { length: 12 },
  (_unused, i) => `## Section ${i}\n${"words of the standing prompt, ".repeat(40)}${i}`,
).join("\n\n");

function call(n: number) {
  const messages: unknown[] = [];
  for (let i = 0; i <= n; i++) {
    messages.push({
      role: "user",
      content: `question ${i} "quoted" {[,:]} \\ ñ 🙂 ${"x".repeat(400)}`,
    });
    messages.push({ role: "assistant", content: [{ type: "text", text: `answer ${i}` }] });
  }
  return {
    runId: `run-${n}`,
    sessionKey: SK,
    model: "m",
    provider: "p",
    modelApi: "messages",
    systemPrompt: `${PROMPT}\n\n## Now\nthis turn is number ${n}, and it says so in a line of its own here`,
    messages,
    tools: [{ name: "read", description: "reads a file ".repeat(30) }],
    effectivePrompt: `prompt ${n}`,
  };
}

/** What a reader gets, as plain JSON. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

/** Every call of the chat, read back one by one. */
function all(mod: typeof import("./dump-writer.js")): unknown[] {
  const n = mod.getRunForSession(SK)?.calls.length ?? 0;
  return Array.from({ length: n }, (_unused, i) => mod.getDumpByIndexForSession(SK, i));
}

describe("forensic run store", () => {
  it("a long chat's file grows with what is new, not with the whole conversation at each call", async () => {
    const mod = await import("./dump-writer.js");
    for (let n = 0; n < 40; n++) {
      await mod.captureForensicDump(call(n));
    }
    const oneCall = JSON.stringify(mod.getDumpForSession(SK)).length;
    expect(fs.statSync(file()).size).toBeLessThan(oneCall * 3);
  });

  it("every call reads back as it was captured, from memory and from disk", async () => {
    const mod = await import("./dump-writer.js");
    const captured: unknown[] = [];
    for (let n = 0; n < 6; n++) {
      await mod.captureForensicDump(call(n));
      captured.push(plain(mod.getDumpForSession(SK)));
    }
    const last = captured[5] as any;
    expect(last.system_prompt.full_text).toBe(call(5).systemPrompt);
    expect(last.conversation_history.messages).toEqual(plain(call(5).messages));
    expect(last.tools.definitions[0].name).toBe("read");
    await mod.finalizeForensicRun(SK, "run-5", [
      { role: "assistant", content: [{ type: "text", text: "the end" }] },
    ]);
    vi.resetModules();
    const cold = await import("./dump-writer.js");
    const run = cold.getRunForSession(SK);
    expect(run?.runId).toBe("run-5");
    expect(plain(all(cold))).toEqual(captured);
    expect(cold.getResponseForSession(SK, 5)).toEqual([{ type: "text", text: "the end" }]);
    expect(cold.getDumpByIndexForSession(SK, 2).conversation_history.messages).toHaveLength(6);
  });

  it("the history's size is counted from each message once, and equals its JSON length", async () => {
    const mod = await import("./dump-writer.js");
    const input = call(3);
    await mod.captureForensicDump(input);
    const dump = mod.getDumpForSession(SK);
    expect(dump.conversation_history.chars).toBe(JSON.stringify(input.messages).length);
    expect(dump.conversation_history.by_role.user.chars).toBe(
      input.messages
        .filter((m) => (m as { role?: string }).role === "user")
        .reduce((n: number, m: unknown) => n + JSON.stringify(m).length, 0),
    );
    await mod.captureForensicDump({ ...input, messages: [] });
    expect(mod.getDumpForSession(SK).conversation_history.chars).toBe(2);
  });

  it("a call keeps its text when the live message changes after it", async () => {
    const mod = await import("./dump-writer.js");
    const live = { role: "user", content: "before" };
    await mod.captureForensicDump({ ...call(0), messages: [live] });
    live.content = "after";
    expect(mod.getDumpForSession(SK).conversation_history.messages[0].content).toBe("before");
  });

  it("a file of the old form is read whole and leaves in the new form with nothing lost", async () => {
    const mod = await import("./dump-writer.js");
    const calls: unknown[] = [];
    for (let n = 0; n < 30; n++) {
      await mod.captureForensicDump(call(n));
      calls.push(plain(mod.getDumpForSession(SK)));
    }
    const old = {
      runId: "run-29",
      startedAt: "2026-11-27T20:21:15.896Z",
      _currentRunStart: 29,
      responses: [],
      dumps: calls,
    };
    fs.writeFileSync(file(), JSON.stringify(old), "utf8");
    const before = fs.statSync(file()).size;
    vi.resetModules();
    const cold = await import("./dump-writer.js");
    expect(plain(all(cold))).toEqual(calls);
    await cold.captureForensicDump(call(30));
    expect(fs.statSync(file()).size).toBeLessThan(before / 5);
    vi.resetModules();
    const again = await import("./dump-writer.js");
    expect(plain(all(again).slice(0, 30))).toEqual(calls);
    expect(again.getRunForSession(SK)?.calls).toHaveLength(31);
  });

  it("a file of the old form that cannot be read is set aside, never written over", async () => {
    const mod = await import("./dump-writer.js");
    await mod.captureForensicDump(call(0));
    const old = {
      runId: "run-0",
      startedAt: "2026-11-27T20:21:15.896Z",
      dumps: [plain(mod.getDumpForSession(SK))],
    };
    const cut = JSON.stringify(old).slice(0, -40);
    fs.writeFileSync(file(), cut, "utf8");
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cold = await import("./dump-writer.js");
    await cold.captureForensicDump(call(1));
    expect(cold.getRunForSession(SK)?.calls).toHaveLength(1);
    const aside = fs.readdirSync(dir()).filter((f) => f.includes(".unreadable-"));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir(), aside[0]), "utf8")).toBe(cut);
    expect(warn.mock.calls.flat().join(" ")).toContain("unreadable");
  });

  it("a log whose last write was cut short goes on after its last whole line", async () => {
    const mod = await import("./dump-writer.js");
    await mod.captureForensicDump(call(0));
    await mod.captureForensicDump(call(1));
    const whole = fs.readFileSync(file(), "utf8");
    fs.writeFileSync(file(), whole.slice(0, -40), "utf8"); // the second call's line, cut
    vi.resetModules();
    const cold = await import("./dump-writer.js");
    expect(cold.getRunForSession(SK)?.calls).toHaveLength(1);
    await cold.captureForensicDump(call(2));
    expect(cold.getRunForSession(SK)?.calls).toHaveLength(2);
    expect(fs.readdirSync(dir()).filter((f) => f.includes(".unreadable-"))).toEqual([]);
    vi.resetModules();
    const again = await import("./dump-writer.js");
    expect(again.getDumpByIndexForSession(SK, 1).current_prompt.text).toBe("prompt 2");
    expect(again.getDumpByIndexForSession(SK, 1).conversation_history.messages).toEqual(
      plain(call(2).messages),
    );
  });

  it("memory holds an index, not the calls: a long chat costs a few bytes per piece", async () => {
    const mod = await import("./dump-writer.js");
    for (let n = 0; n < 40; n++) {
      await mod.captureForensicDump(call(n));
    }
    const { listCaches } = await import("../infra/cache-accounting.js");
    const row = listCaches().find((r) => r.name === "forensic.run-index");
    expect(row?.entries).toBe(1);
    // 80 messages + 13 sections + 1 tool list in the pool, 40 calls; the file holds every text of them
    expect(row!.bytes).toBeLessThan(40_000);
    expect(fs.statSync(file()).size).toBeGreaterThan(row!.bytes);
    expect(row!.limitBytes).toBeGreaterThan(0);
  });

  it("the file reader agrees with JSON.parse at every chunk size", () => {
    const doc = {
      runId: 'r"1\\',
      n: -1.5e3,
      nothing: null,
      yes: true,
      nested: { dumps: [1, { pool: [2] }], "a:b": "c,d]}" },
      pool: [{ t: '{"x":[1,2]}' }, "text, with ] and }", 7, [], {}],
      responses: [[], [{ text: "ñ🙂 \n" }]],
      dumps: [{ meta: { a: [] } }, {}, { s: "\\" }],
      last: "z",
    };
    const p = path.join(stateDir, "doc.json");
    for (const text of [JSON.stringify(doc), JSON.stringify(doc, null, 2)]) {
      fs.writeFileSync(p, text, "utf8");
      for (const size of [1, 2, 3, 7, 64, 100_000]) {
        const seen: any = {};
        scanRunFile(
          p,
          (key, piece, item) => {
            if (item) {
              (seen[key] ??= []).push(JSON.parse(piece));
            } else {
              seen[key] = JSON.parse(piece);
            }
          },
          size,
        );
        expect(seen).toEqual(doc);
      }
    }
    for (const bad of ["", "{", '{"runId":"a","dumps":[{}', "null"]) {
      fs.writeFileSync(p, bad, "utf8");
      expect(() => scanRunFile(p, () => {})).toThrow();
    }
  });
});
