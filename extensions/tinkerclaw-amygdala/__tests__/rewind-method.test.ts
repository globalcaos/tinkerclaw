import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REWOUND_ALL_PREFIX, RewindRegistry, rewindTurn, type SessionMap } from "../src/rewind.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "amy-rewind-m-"));
  dirs.push(d);
  return d;
};
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

const S = "sess-orig";
const line = (o: Record<string, unknown>) => JSON.stringify({ sessionId: S, ...o });
const transcript = () =>
  [
    line({ type: "attachment", uuid: "a1" }),
    line({ type: "user", uuid: "u1", message: { content: "first question" } }),
    line({
      type: "assistant",
      uuid: "r1",
      message: { content: [{ type: "text", text: "answer" }] },
    }),
    line({ type: "user", uuid: "u2", message: { content: "the refused request" } }),
    line({
      type: "assistant",
      uuid: "r2",
      message: { content: [{ type: "text", text: "I can't help with that" }] },
    }),
  ].join("\n") + "\n";

class FakeMap implements SessionMap {
  pointed: Array<[string, string]> = [];
  constructor(
    private readonly path: string | null,
    private readonly runner = "cc-bridge",
    private readonly allow = true,
    private readonly current = S,
  ) {}
  transcriptPathFor() {
    return this.path;
  }
  runnerFor() {
    return this.runner;
  }
  currentSessionId() {
    return this.current;
  }
  point(key: string, id: string) {
    if (!this.allow) return false;
    this.pointed.push([key, id]);
    return true;
  }
}

function setup() {
  const d = tmp();
  const path = join(d, `${S}.jsonl`);
  writeFileSync(path, transcript());
  return { d, path, registry: new RewindRegistry(join(d, "state", "rewinds.json")) };
}

describe("rewind targets only the newest exchange (2026-09-30)", () => {
  it("Rewind pressed on an older turn is refused: no fork, no re-point, nothing recorded", () => {
    const { d, path, registry } = setup();
    const map = new FakeMap(path);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "k#1",
      newestTurnId: "k#2",
      now: 5,
    });
    expect(r).toMatchObject({ ok: false, capability: "claude-fork" });
    expect(r.reason).toMatch(/newest exchange/);
    expect(map.pointed).toEqual([]);
    expect(registry.latestFor("k")).toBeUndefined();
    expect(readdirSync(d).filter((f) => f.endsWith(".jsonl"))).toEqual([`${S}.jsonl`]);
  });

  it("the newest turn rewinds, and then counts as rewound for the next one", () => {
    const { path, registry } = setup();
    const map = new FakeMap(path);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "k#2",
      newestTurnId: "k#2",
      now: 5,
    });
    expect(r.ok).toBe(true);
    expect([...registry.rewoundTurns("k")]).toEqual(["k#2"]);
  });
});

// 2026-10-22: Rewind is attached to its turn, so it can drop more than one turn from history.
describe("rewind to an older turn, named by its prompt", () => {
  it("drops that exchange and every later one, and hands back that turn's prompt", () => {
    const { path, registry } = setup();
    const map = new FakeMap(path);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "k#1",
      newestTurnId: "k#2",
      fromPrompt: "first question",
      now: 5,
    });
    // "first question" is the first exchange, so nothing is left: no copy is written and the tab is released from its
    // session under a marker id (ruling of 2026-11-13, see rewind.test.ts).
    expect(r).toMatchObject({ ok: true, whole: true, restoredPrompt: "first question" });
    expect(r.forkSessionId?.startsWith(REWOUND_ALL_PREFIX)).toBe(true);
    expect(map.pointed).toEqual([["k", r.forkSessionId]]);
  });

  it("a whole conversation rewound: the original file is untouched, no copy exists, and Undo points the tab back", () => {
    const { d, path, registry } = setup();
    const before = sha(path);
    const map = new FakeMap(path);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "",
      fromPrompt: "first question",
      now: 5,
    });
    expect(r.ok).toBe(true);
    expect(sha(path)).toBe(before);
    expect(readdirSync(d).filter((f) => f.endsWith(".jsonl"))).toEqual([`${S}.jsonl`]);
    expect(registry.latestFor("k")).toMatchObject({
      originalSessionId: S,
      forkSessionId: r.forkSessionId,
      forkPath: "",
      prompt: "first question",
    });
    const u = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "",
      undo: true,
      now: 6,
    });
    expect(u).toMatchObject({ ok: true, restoredSessionId: S, restoredPrompt: "first question" });
    expect(map.pointed.at(-1)).toEqual(["k", S]);
  });

  it("a whole rewind the tab cannot be pointed away for changes nothing", () => {
    const { d, path, registry } = setup();
    const map = new FakeMap(path, "cc-bridge", false);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "",
      fromPrompt: "first question",
      now: 5,
    });
    expect(r.ok).toBe(false);
    expect(registry.latestFor("k")).toBeUndefined();
    expect(readdirSync(d).filter((f) => f.endsWith(".jsonl"))).toEqual([`${S}.jsonl`]);
  });

  it("a tab already rewound to nothing says so, and writes nothing", () => {
    const { registry } = setup();
    const map = new FakeMap(null, "cc-bridge", true, `${REWOUND_ALL_PREFIX}abc`);
    const r = rewindTurn({ sessionMap: map, registry, sessionKey: "k", turnId: "", now: 5 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/already empty/);
    expect(map.pointed).toEqual([]);
  });

  it("a released tab still rewinds to a prompt of a session only the rewind registry remembers (2026-11-28)", () => {
    const { d, path, registry } = setup();
    // An earlier rewind of this tab replaced `S` with a fork; the bridge map has since forgotten both.
    registry.add({
      sessionKey: "k",
      turnId: "t0",
      originalSessionId: S,
      forkSessionId: "old-fork",
      forkPath: join(d, "old-fork.jsonl"),
      prompt: "",
      ts: 1,
      undone: false,
    });
    const before = sha(path);
    const map = new FakeMap(null, "cc-bridge", true, `${REWOUND_ALL_PREFIX}abc`);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "",
      fromPrompt: "the refused request",
      now: 5,
    });
    expect(r.ok).toBe(true);
    expect(r.restoredPrompt).toBe("the refused request");
    expect(map.pointed.length).toBe(1);
    expect(sha(path)).toBe(before);
    // The very first prompt of the chat: everything goes, the tab is released again.
    const first = rewindTurn({
      sessionMap: new FakeMap(null, "cc-bridge", true, `${REWOUND_ALL_PREFIX}def`),
      registry,
      sessionKey: "k",
      turnId: "",
      fromPrompt: "first question",
      now: 6,
    });
    expect(first.ok).toBe(true);
    expect(first.whole).toBe(true);
  });

  it("the time of the prompt row travels to the cut: the older of two identical prompts goes, with the newer", () => {
    const { d, path, registry } = setup();
    const T0 = Date.parse("2026-11-13T14:00:00.000Z");
    const at = (uuid: string, text: string, ms: number) =>
      line({
        type: "user",
        uuid,
        timestamp: new Date(ms).toISOString(),
        message: { content: text },
      });
    const said = (uuid: string, text: string) =>
      line({ type: "assistant", uuid, message: { content: [{ type: "text", text }] } });
    writeFileSync(
      path,
      [
        at("u1", "first question", T0),
        said("r1", "answer"),
        at("u2", "go on", T0 + 60_000),
        said("r2", "work ONE"),
        at("u3", "go on", T0 + 900_000),
        said("r3", "work TWO"),
      ].join("\n") + "\n",
    );
    const map = new FakeMap(path);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "k#2",
      newestTurnId: "k#3",
      fromPrompt: "go on",
      fromPromptAt: T0 + 55_000,
      now: 5,
    });
    expect(r).toMatchObject({ ok: true, restoredPrompt: "go on", cutAt: T0 + 60_000 });
    const fork = readFileSync(join(d, `${r.forkSessionId}.jsonl`), "utf-8");
    expect(fork).toContain("first question");
    expect(fork).not.toContain("work ONE");
    expect(fork).not.toContain("work TWO");
  });

  it("orLast: a newest exchange the transcript cannot name still rewinds the last one", () => {
    const { path, registry } = setup();
    const map = new FakeMap(path);
    const named = {
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "",
      fromPrompt: "a row only the page has",
      now: 5,
    };
    expect(rewindTurn(named).ok).toBe(false);
    expect(rewindTurn({ ...named, orLast: true })).toMatchObject({
      ok: true,
      restoredPrompt: "the refused request",
    });
  });

  it("an older turn in a longer chat rewinds, with both later exchanges gone from the fork", () => {
    const { d, path, registry } = setup();
    writeFileSync(
      path,
      transcript() +
        [
          line({ type: "user", uuid: "u3", message: { content: "no rewind button shows" } }),
          line({
            type: "assistant",
            uuid: "r3",
            message: { content: [{ type: "text", text: "checking" }] },
          }),
        ].join("\n") +
        "\n",
    );
    const map = new FakeMap(path);
    const before = sha(path);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "k#2",
      newestTurnId: "k#3",
      fromPrompt: "the  refused request",
      now: 5,
    });
    expect(r.ok).toBe(true);
    expect(r.restoredPrompt).toBe("the refused request");
    const fork = readFileSync(join(d, `${r.forkSessionId}.jsonl`), "utf-8");
    expect(fork).toContain("first question");
    expect(fork).not.toContain("the refused request");
    expect(fork).not.toContain("no rewind button shows");
    expect(sha(path)).toBe(before);
    expect([...registry.rewoundTurns("k")]).toEqual(["k#2"]);
  });

  it("a prompt the transcript does not hold is refused: no fork, no re-point", () => {
    const { d, path, registry } = setup();
    const map = new FakeMap(path);
    const r = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "k#1",
      fromPrompt: "words the page shows but the model never got",
      now: 5,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/not in the model's transcript/);
    expect(map.pointed).toEqual([]);
    expect(readdirSync(d).filter((f) => f.endsWith(".jsonl"))).toEqual([`${S}.jsonl`]);
  });
});

describe("amygdala2.rewind against an injected session map", () => {
  it("inert with no session map: nothing is read or written", () => {
    const { registry } = setup();
    const r = rewindTurn({ registry, sessionKey: "k", turnId: "t", now: 1 });
    expect(r).toMatchObject({ ok: false, capability: "unsupported" });
    expect(registry.latestFor("k")).toBeUndefined();
  });

  it("a reply still running in the tab: refused before anything is forked or re-pointed (Rewind and Undo)", () => {
    const { d, path, registry } = setup();
    const map = Object.assign(new FakeMap(path), { busy: () => true });
    for (const undo of [false, true]) {
      const r = rewindTurn({
        sessionMap: map,
        registry,
        sessionKey: "k",
        turnId: "t",
        undo,
        now: 1,
      });
      expect(r).toMatchObject({ ok: false, capability: "claude-fork" });
      expect(r.reason).toMatch(/still running/);
    }
    expect(map.pointed).toEqual([]);
    expect(readdirSync(d).filter((f) => f.endsWith(".jsonl"))).toEqual([`${S}.jsonl`]);
  });

  it("unsupported runner: no fork, no re-point", () => {
    const { path, registry } = setup();
    const map = new FakeMap(path, "native");
    const r = rewindTurn({ sessionMap: map, registry, sessionKey: "k", turnId: "t", now: 1 });
    expect(r).toMatchObject({ ok: false, capability: "unsupported" });
    expect(map.pointed).toEqual([]);
  });

  it("writes the truncated copy under a new id, points the tab at it, never modifies the original, returns the prompt", () => {
    const { d, path, registry } = setup();
    const before = sha(path);
    const map = new FakeMap(path);
    const r = rewindTurn({ sessionMap: map, registry, sessionKey: "k", turnId: "t", now: 5 });
    expect(r).toMatchObject({
      ok: true,
      capability: "claude-fork",
      originalSessionId: S,
      restoredPrompt: "the refused request",
    });
    expect(r.forkSessionId).toBeTruthy();
    expect(map.pointed).toEqual([["k", r.forkSessionId]]);
    const forkPath = join(d, `${r.forkSessionId}.jsonl`);
    expect(existsSync(forkPath)).toBe(true);
    expect(readFileSync(forkPath, "utf-8")).not.toContain("the refused request");
    expect(sha(path)).toBe(before);
  });

  it("Undo points the tab back at the original and marks the rewind undone; a second Undo has nothing to do", () => {
    const { path, registry } = setup();
    const map = new FakeMap(path);
    const r = rewindTurn({ sessionMap: map, registry, sessionKey: "k", turnId: "t", now: 5 });
    const u = rewindTurn({
      sessionMap: map,
      registry,
      sessionKey: "k",
      turnId: "t",
      undo: true,
      now: 6,
    });
    expect(u).toMatchObject({
      ok: true,
      restoredSessionId: S,
      restoredPrompt: "the refused request",
    });
    expect(map.pointed.at(-1)).toEqual(["k", S]);
    expect(registry.latestFor("k")).toBeUndefined();
    expect(
      rewindTurn({ sessionMap: map, registry, sessionKey: "k", turnId: "t", undo: true, now: 7 }),
    ).toMatchObject({
      ok: false,
      reason: "nothing to undo",
    });
    expect(r.forkSessionId).toBeTruthy();
  });

  it("if the tab cannot be re-pointed, our unused copy is removed and the original is untouched", () => {
    const { d, path, registry } = setup();
    const before = sha(path);
    const map = new FakeMap(path, "cc-bridge", false);
    const r = rewindTurn({ sessionMap: map, registry, sessionKey: "k", turnId: "t", now: 1 });
    expect(r.ok).toBe(false);
    expect(sha(path)).toBe(before);
    const jsonl = readdirSync(d).filter((f) => f.endsWith(".jsonl"));
    expect(jsonl).toEqual([`${S}.jsonl`]);
    expect(registry.latestFor("k")).toBeUndefined();
  });

  it("no transcript for the tab, or nothing to rewind to, fails cleanly", () => {
    const { d, registry } = setup();
    expect(
      rewindTurn({ sessionMap: new FakeMap(null), registry, sessionKey: "k", turnId: "t", now: 1 }),
    ).toMatchObject({ ok: false });
    const none = join(d, "none.jsonl");
    writeFileSync(none, `${line({ type: "attachment", uuid: "a" })}\n`);
    expect(
      rewindTurn({ sessionMap: new FakeMap(none), registry, sessionKey: "k", turnId: "t", now: 1 }),
    ).toMatchObject({ ok: false, reason: "no user prompt found in the transcript" });
  });

  it("the registry survives a restart and is written 0600", () => {
    const { d, path } = setup();
    const file = join(d, "state", "rewinds.json");
    const reg1 = new RewindRegistry(file);
    rewindTurn({
      sessionMap: new FakeMap(path),
      registry: reg1,
      sessionKey: "k",
      turnId: "t",
      now: 1,
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const reg2 = new RewindRegistry(file);
    expect(reg2.latestFor("k")?.originalSessionId).toBe(S);
  });
});
