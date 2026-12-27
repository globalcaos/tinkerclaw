// FORK 2026-11-29 (secret keeper turn 20): redaction must reach an open page. FAKE values only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { emitSessionAnswersSuperseded } from "../sessions/transcript-events.js";
import { __tinkerBridgeSessionMapCacheTesting } from "./tinker-bridge-session-map.js";
import { TranscriptIndex } from "./transcript-index.js";
import {
  parseRewriteLines,
  pollRewrites,
  rewriteWatchLog,
  sessionKeysForTranscript,
  startTranscriptRewriteWatch,
} from "./transcript-rewrite-watch.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
function tmpdir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rw-"));
  dirs.push(d);
  return d;
}

describe("the rewrite signal", () => {
  it("names the complete lines' paths once and leaves a partial line for later", () => {
    const t =
      '{"t":"x","path":"/a/1.jsonl"}\n{"t":"x","path":"/a/1.jsonl"}\nnot json\n{"path":"rel"}\n{"path":"/a/2';
    const r = parseRewriteLines(t);
    expect(r.paths).toEqual(["/a/1.jsonl"]);
    expect(r.consumed).toBe(t.lastIndexOf("\n") + 1);
  });

  it("forgets each rewritten file and broadcasts session.redacted once per session key", () => {
    const d = tmpdir();
    const sig = path.join(d, "rewritten.jsonl");
    fs.writeFileSync(sig, "");
    const forgotten: string[] = [];
    const sent: unknown[] = [];
    const deps = {
      signalPath: sig,
      broadcast: (event: string, payload: unknown) => sent.push([event, payload]),
      forget: (p: string) => forgotten.push(p),
      keysOf: (p: string) =>
        p.endsWith("a.jsonl")
          ? ["agent:main:tinker:aaa"]
          : p.endsWith("b.jsonl")
            ? ["agent:main:tinker:aaa", "k2"]
            : [],
    };
    let off = pollRewrites(0, deps);
    expect(off).toBe(0);
    fs.appendFileSync(
      sig,
      '{"t":"1","path":"/x/a.jsonl"}\n{"t":"1","path":"/x/b.jsonl"}\n{"t":"1","path":"/x/c.jsonl"}\n',
    );
    off = pollRewrites(off, deps);
    expect(forgotten).toEqual(["/x/a.jsonl", "/x/b.jsonl", "/x/c.jsonl"]);
    expect(sent).toEqual([
      ["session.redacted", { sessionKey: "agent:main:tinker:aaa" }],
      ["session.redacted", { sessionKey: "k2" }],
    ]);
    expect(pollRewrites(off, deps)).toBe(off);
    expect(sent.length).toBe(2);
  });
});

// FORK 2026-11-29 (turn 21): a Tinker chat's link to its Claude Code transcript is in the bridge's session map
// (`~/.openclaw/tinker-bridge/session-map.json`), not in the session store: measured on the reference install,
// 0 of 528 store entries carry a claude-cli binding. A lookup through the store alone named no chat at all.
describe("which chats show a rewritten Claude Code transcript", () => {
  it("finds them through the bridge's session map, and through a store binding where there is one", () => {
    const home = tmpdir();
    fs.mkdirSync(path.join(home, ".openclaw", "tinker-bridge"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".openclaw", "tinker-bridge", "session-map.json"),
      JSON.stringify({
        "tinker-sp-1": { sessionId: "cli-1", openclawSessionId: "oc-1", updatedAt: 1 },
        "tinker-sp-2": { sessionId: "cli-1", openclawSessionId: "oc-2", updatedAt: 2 },
        "tinker-sp-3": { sessionId: "cli-9", openclawSessionId: "oc-4", updatedAt: 3 },
        "tinker-sp-4": { sessionId: "cli-1", updatedAt: 4 },
      }),
    );
    __tinkerBridgeSessionMapCacheTesting.clear();
    // Only the two fields the lookup reads; a whole SessionEntry is not needed here.
    const store = {
      "agent:main:tinker:aaa": { sessionId: "oc-1" },
      "agent:main:tinker:bbb": {
        sessionId: "oc-3",
        cliSessionBindings: { "claude-cli": { sessionId: "cli-1" } },
      },
      "agent:main:tinker:ccc": { sessionId: "oc-4" },
      "agent:main:tinker:ddd": { sessionId: "oc-5" },
    } as unknown as Record<string, SessionEntry>;
    const file = path.join(home, ".claude", "projects", "-some-dir", "cli-1.jsonl");
    expect(sessionKeysForTranscript(file, { store, homeDir: home })).toEqual([
      "agent:main:tinker:aaa",
      "agent:main:tinker:bbb",
    ]);
    const other = path.join(home, ".claude", "projects", "-some-dir", "cli-7.jsonl");
    expect(sessionKeysForTranscript(other, { store, homeDir: home })).toEqual([]);
  });
});

describe("TranscriptIndex and an in-place rewrite", () => {
  it("a same-size rewrite of a middle row is a full build: new text, new epoch", () => {
    const d = tmpdir();
    const p = path.join(d, "t.jsonl");
    const H = { type: "session", version: 3, id: "s", timestamp: "t", cwd: "/" };
    const row = (id: string, parentId: string | null, text: string) => ({
      type: "message",
      id,
      parentId,
      message: { role: "user", content: text },
    });
    const key = "FAKE-key-0123456789abcdefghij";
    const label = "[[SECRET:abcdefgh]]".padEnd(key.length, " ");
    fs.writeFileSync(
      p,
      [H, row("a", null, "my key " + key), row("b", "a", "after")]
        .map((o) => JSON.stringify(o) + "\n")
        .join(""),
    );
    const ix = new TranscriptIndex(p);
    const v1 = ix.refresh();
    expect(JSON.stringify(v1.entries[0].raw)).toContain(key);
    const text = fs.readFileSync(p, "utf8").replace(key, label);
    expect(text.length).toBe(fs.statSync(p).size);
    const before = fs.statSync(p);
    fs.writeFileSync(p, text); // same inode, same size
    fs.utimesSync(p, new Date(), new Date(before.mtimeMs + 5000));
    const v2 = ix.refresh();
    expect(JSON.stringify(v2.entries[0].raw)).not.toContain(key);
    expect(v2.epoch).not.toBe(v1.epoch);
  });
});

// Turn 23: on 2026-11-29 the master could not tell from the gateway log whether a session.redacted had gone out.
describe("each broadcast is logged", () => {
  it("one info line per session key, with its number of rewritten files (the real logger, spied)", () => {
    const d = tmpdir();
    const sig = path.join(d, "rewritten.jsonl");
    fs.writeFileSync(
      sig,
      '{"t":"1","path":"/x/a.jsonl"}\n{"t":"1","path":"/x/b.jsonl"}\n{"t":"1","path":"/x/c.jsonl"}\n',
    );
    const info = vi.spyOn(rewriteWatchLog, "info").mockImplementation(() => {});
    try {
      pollRewrites(0, {
        signalPath: sig,
        broadcast: () => {},
        forget: () => {},
        keysOf: (p: string) =>
          p.endsWith("a.jsonl")
            ? ["agent:main:tinker:aaa"]
            : p.endsWith("b.jsonl")
              ? ["agent:main:tinker:aaa", "k2"]
              : [],
      });
      expect(info.mock.calls.map((c) => c[0])).toEqual([
        "session.redacted sent: session=agent:main:tinker:aaa files=2",
        "session.redacted sent: session=k2 files=1",
      ]);
    } finally {
      info.mockRestore();
    }
  });
});

describe("answers a run replaced", () => {
  it("reaches open pages as session.redacted, until the watch stops", () => {
    const sent: unknown[] = [];
    const stop = startTranscriptRewriteWatch({
      signalPath: path.join(tmpdir(), "rewritten.jsonl"),
      broadcast: (event, payload) => sent.push([event, payload]),
    });
    emitSessionAnswersSuperseded("agent:main:tinker:aaa");
    stop();
    emitSessionAnswersSuperseded("agent:main:tinker:bbb");
    expect(sent).toEqual([["session.redacted", { sessionKey: "agent:main:tinker:aaa" }]]);
  });
});
