import fs from "node:fs";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../config/config.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions.js";
import { mainThreadScopeState } from "../../infra/main-thread-scope.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { __claudeCliTranscriptCacheTesting } from "../cli-session-history.claude.js";
import { __resetCliHistoryMergeMemoForTest } from "../cli-session-history.js";
import { PROMPT_KEY_CUSTOM_TYPE } from "../prompt-key-marker.js";
import {
  __resetTranscriptReadCacheForTest,
  __transcriptReadProtectedForTest,
  prewarmSessionMessageProjection,
  readBackgroundWakeRows,
  readSessionContextMessages,
  readSessionMessages,
  readTranscriptTree,
} from "../session-utils.fs.js";
import { getTranscriptIndex } from "../transcript-index.js";
import {
  __chatHistoryWithoutPrewarmForTest,
  __resetChatHistoryProjectionMemoForTest,
  chatHandlers,
} from "./chat.js";
import type { GatewayRequestContext } from "./types.js";

const sessionKey = "agent:main:main";
const cliId = "aaaa1000-3333-4222-8888-222233334444";
const base = Date.UTC(2026, 11, 1);
const context = {
  logGateway: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  loadGatewayModelCatalog: async () => [],
} as unknown as GatewayRequestContext;

type Reply = {
  messages: Array<{
    role: string;
    __openclaw?: { seq?: number; kind?: string; importedFrom?: string };
  }>;
  cursor: {
    epoch: string | null;
    firstSeq: number;
    lastSeq: number;
    reset: boolean;
    userRowsBefore: number;
  };
};

async function history(params: Record<string, unknown>, reference = false): Promise<Reply> {
  const handler = reference ? __chatHistoryWithoutPrewarmForTest : chatHandlers["chat.history"];
  let answer: Reply | undefined;
  await handler({
    req: { type: "req", id: "history-tail", method: "chat.history" },
    params: { sessionKey, ...params },
    respond: (ok, payload, error) => {
      expect(ok, error?.message).toBe(true);
      answer = payload as Reply;
    },
    context,
    client: null,
    isWebchatConnect: () => false,
  });
  if (!answer) {
    throw new Error("chat.history did not reply");
  }
  return answer;
}

function answer(sm: SessionManager, text: string, timestamp: number) {
  return sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.4",
    stopReason: "stop",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
}

function turn(sm: SessionManager, i: number, pad = 0) {
  const ts = base + 60_000 * i;
  sm.appendCustomEntry(PROMPT_KEY_CUSTOM_TYPE, { sessionKey, idempotencyKey: "key-" + i, ts });
  const user = sm.appendMessage({ role: "user", content: "question " + i, timestamp: ts });
  answer(sm, "answer " + i + "ü".repeat(pad), ts + 500);
  return user;
}

type Fixture = { sm: SessionManager; file: string; id: string; store: string };
async function withTranscript(run: (fixture: Fixture) => Promise<void>, cli = false) {
  await withStateDirEnv("history-file-tail-", async ({ stateDir, tempRoot }) => {
    vi.stubEnv("HOME", tempRoot);
    const dir = path.join(stateDir, "agents", "main", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    const sm = SessionManager.create(tempRoot, dir);
    const id = sm.getSessionId();
    const file = sm.getSessionFile()!;
    const store = path.join(dir, "sessions.json");
    fs.writeFileSync(
      store,
      JSON.stringify({
        [sessionKey]: {
          sessionId: id,
          sessionFile: file,
          updatedAt: base,
          thinkingLevel: "low",
          ...(cli ? { claudeCliSessionId: cliId } : {}),
        },
      }),
    );
    const cfg = {
      session: { mainKey: "main", store },
      agents: { list: [{ id: "main", default: true }] },
    };
    setRuntimeConfigSnapshot(cfg, cfg);
    for (let i = 0; i < 720; i++) {
      turn(sm, i, 3000);
    }
    if (cli) {
      const project = path.join(tempRoot, ".claude", "projects", "spec");
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(
        path.join(project, cliId + ".jsonl"),
        JSON.stringify({
          type: "user",
          uuid: "cli-unique",
          timestamp: new Date(base + 750 * 60_000).toISOString(),
          message: { role: "user", content: "imported from a different run" },
        }) + "\n",
      );
    }
    try {
      await run({ sm, file, id, store });
    } finally {
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetChatHistoryProjectionMemoForTest();
  __resetTranscriptReadCacheForTest();
  __resetCliHistoryMergeMemoForTest();
  __claudeCliTranscriptCacheTesting.reset();
  clearSessionStoreCacheForTest();
  resetConfigRuntimeState();
});

describe("chat.history file tail", () => {
  it("rechecks a file appended during the RPC, and resumes and pages under the same epoch", async () => {
    await withTranscript(async ({ sm, file, store, id }) => {
      const first = await history({ limit: 1 });
      getTranscriptIndex(file).demote();
      const kept = turn(sm, 720);
      sm.appendCompaction("resumable context", kept, 30000);
      for (const [i, params] of [{ limit: 1 }, { limit: 16 }, {}].entries()) {
        // The wrapper has entered prewarm but has yet to serve the request.
        const pending = history(params);
        turn(sm, 721 + i);
        const updated = await pending;
        if (i === 0) {
          expect(getTranscriptIndex(file).isMaterialized).toBe(false);
        }
        expect(updated.cursor.epoch).toBe(first.cursor.epoch);
        expect(updated.cursor.lastSeq).toBe(first.cursor.lastSeq + 5 + i * 2);
        expect(JSON.stringify(updated)).toBe(JSON.stringify(await history(params, true)));
      }
      const { epoch, lastSeq } = first.cursor;
      const delta = await history({ afterSeq: lastSeq, epoch, limit: 16 });
      expect(delta.cursor.reset).toBe(false);
      expect(delta.messages.map((m) => m.__openclaw?.seq)).toEqual(
        Array.from({ length: 9 }, (_, i) => lastSeq + i + 1),
      );
      // Page from an actual small tail all the way to row 1. Include the compaction
      // and the rows it no longer sends to the model.
      let page = await history({ limit: 16 });
      const seqs = page.messages.map((m) => m.__openclaw?.seq);
      while (page.cursor.firstSeq > 1) {
        const beforeSeq = page.cursor.firstSeq;
        page = await history({ beforeSeq, epoch, limit: 180 });
        expect(page.cursor.reset).toBe(false);
        expect(page.cursor.firstSeq).toBeLessThan(beforeSeq);
        seqs.unshift(...page.messages.map((m) => m.__openclaw?.seq));
      }
      expect(seqs).toEqual(Array.from({ length: lastSeq + 9 }, (_, i) => i + 1));
      const wake = readBackgroundWakeRows(id, store, file);
      expect(wake).toHaveLength(lastSeq + 8);
      expect(wake?.[0]).toMatchObject({ idempotencyKey: "key-0" });
      expect(wake?.at(-2)).toMatchObject({ idempotencyKey: "key-723" });
      const resumed = readSessionContextMessages(id, store, file);
      expect(resumed).toHaveLength(9);
      expect(resumed[0]).toEqual({ role: "compactionSummary", summary: "resumable context" });
      expect(resumed[1]).toMatchObject({ role: "user", content: "question 720" });
    });
  }, 30_000);

  it("carries a sliced append's counts through demotion and keeps replay's complete tree", async () => {
    await withTranscript(async ({ sm, file, store, id }) => {
      const first = await history({ limit: 16 });
      // Reuse the sliced cold walk's final prompt. A full walk would yield several times.
      for (let i = 720; i < 740; i++) {
        turn(sm, i);
      }
      let slices = 0;
      await prewarmSessionMessageProjection(id, store, file, (fn) => {
        slices++;
        return fn();
      });
      expect(slices).toBe(2); // load and a single projection slice
      const index = getTranscriptIndex(file);
      expect(index.demote()).toBe(true);
      turn(sm, 740);
      const tail = await history({ limit: 16 });
      expect(index.isMaterialized).toBe(false);
      expect(tail.cursor).toMatchObject({
        epoch: first.cursor.epoch,
        lastSeq: 1482,
        userRowsBefore: 733,
      });
      expect(JSON.stringify(tail)).toBe(JSON.stringify(await history({ limit: 16 }, true)));
      const fork = sm.getLeafId();
      const offBranch = turn(sm, 741);
      sm.branch(fork!);
      const active = turn(sm, 742);
      const tree = readTranscriptTree(id, store, file);
      expect(tree?.entries.map((entry) => entry.id)).toEqual(
        sm.getEntries().map((entry) => entry.id),
      );
      expect(tree?.branch.map((entry) => entry.id)).toEqual(
        sm.getBranch().map((entry) => entry.id),
      );
      expect(tree?.branch.some((entry) => entry.id === offBranch)).toBe(false);
      expect(tree?.branch.some((entry) => entry.id === active)).toBe(true);
    });
  }, 30_000);

  it("keeps a full read's standing when a tail poll drops it because the file grew", async () => {
    await withTranscript(async ({ sm, file, store, id }) => {
      readSessionMessages(id, store, file);
      expect(__transcriptReadProtectedForTest(file)).toBe(false);
      turn(sm, 720);
      await history({ limit: 1 });
      // The tail read released the stale full read instead of serving from it.
      expect(__transcriptReadProtectedForTest(file)).toBeUndefined();
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 2_000);
      readSessionMessages(id, store, file);
      expect(__transcriptReadProtectedForTest(file)).toBe(true);
    });
  }, 30_000);

  it("widens through hidden rows and preserves spent error seqs and unclaimed prompt keys", async () => {
    await withTranscript(async ({ sm, file }) => {
      const before = await history({ limit: 16 });
      getTranscriptIndex(file).demote();
      sm.appendCustomEntry("openclaw:prompt-error", { error: "idle timeout" });
      answer(sm, "retry succeeded", base + 44_000_000);
      sm.appendCustomEntry(PROMPT_KEY_CUSTOM_TYPE, { sessionKey, idempotencyKey: "superseded" });
      sm.appendMessage({
        role: "user",
        timestamp: base + 44_001_000,
        content:
          "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nprivate\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      });
      turn(sm, 740);
      for (let i = 0; i < 50; i++) {
        sm.appendMessage({ role: "user", content: "   ", timestamp: base + 45_000_000 + i });
      }
      const result = await history({ limit: 1 });
      expect(result.cursor.lastSeq).toBe(before.cursor.lastSeq + 54);
      expect(JSON.stringify(result)).toBe(JSON.stringify(await history({ limit: 1 }, true)));
      const more = await history({ limit: 16 });
      expect(JSON.stringify(more)).toContain("supersededIdempotencyKeys");
      expect(JSON.stringify(more)).not.toContain("private");
      expect(JSON.stringify(more)).toBe(JSON.stringify(await history({ limit: 16 }, true)));
    });
  });

  it("can re-open a display cut in full without poisoning the full transcript", async () => {
    await withTranscript(async ({ sm, file, id, store }) => {
      await history({ limit: 1 });
      getTranscriptIndex(file).demote();
      const body = "z".repeat(110_000) + "uncut-body-end";
      answer(sm, body, base + 46_000_000);
      const cut = await history({ limit: 1 });
      expect(JSON.stringify(cut)).not.toContain("uncut-body-end");
      const expanded = await history({ limit: 1, maxChars: 120_000 });
      expect(JSON.stringify(expanded)).toContain("uncut-body-end");
      expect(expanded.cursor).toEqual(cut.cursor);
      const all = readSessionMessages(id, store, file);
      expect(all).toHaveLength(1441);
      expect(all.at(-1)).toMatchObject({ content: [{ type: "text", text: body }] });
    });
  });

  it("defers a parseable last line without a newline to pi and notices a same-size rewrite", async () => {
    await withTranscript(async ({ sm, file }) => {
      const first = await history({ limit: 1 });
      getTranscriptIndex(file).demote();
      turn(sm, 720);
      fs.truncateSync(file, fs.statSync(file).size - 1);
      const partial = await history({ limit: 1 });
      expect(partial.cursor.epoch).toBeNull();
      expect(JSON.stringify(partial)).toBe(JSON.stringify(await history({ limit: 1 }, true)));
      fs.appendFileSync(file, "\n");
      const complete = await history({ limit: 1 });
      expect(complete.cursor.epoch).toBe(first.cursor.epoch);
      // A scrubber can replace a string without changing the inode, length or end probes.
      const offset = fs.readFileSync(file).indexOf("question 680");
      const fd = fs.openSync(file, "r+");
      try {
        fs.writeSync(fd, "QUESTION 680", offset);
      } finally {
        fs.closeSync(fd);
      }
      fs.utimesSync(file, base / 1000, base / 1000);
      expect(getTranscriptIndex(file).plannedRefresh(fs.statSync(file))).toBe("rewrite");
      const edited = await history({ limit: 100 });
      expect(edited.cursor.epoch).not.toBe(first.cursor.epoch);
      expect(JSON.stringify(edited)).toContain("QUESTION 680");
      expect(JSON.stringify(edited)).toBe(JSON.stringify(await history({ limit: 100 }, true)));
    });
  });

  it("abandons prior positions on a fork and on replacement of the same path", async () => {
    await withTranscript(async ({ sm, file }) => {
      const old = await history({ limit: 1 });
      getTranscriptIndex(file).demote();
      sm.branch(sm.getEntries()[15]!.id);
      turn(sm, 730);
      const fork = await history({ limit: 16 });
      expect(fork.cursor.epoch).not.toBe(old.cursor.epoch);
      expect(JSON.stringify(fork)).toBe(JSON.stringify(await history({ limit: 16 }, true)));
      const rotated = file + ".next";
      fs.copyFileSync(file, rotated);
      fs.renameSync(rotated, file);
      const next = await history({ limit: 1 });
      expect(next.cursor.epoch).not.toBe(fork.cursor.epoch);
      expect(JSON.stringify(next)).toBe(JSON.stringify(await history({ limit: 1 }, true)));
    });
  });

  it("reads only the indexed suffix after demotion, preserving compactions, keys and cursor bytes", async () => {
    await withTranscript(async ({ sm, file }) => {
      const first = await history({ limit: 1 }, true);
      const ix = getTranscriptIndex(file);
      expect(ix.demote()).toBe(true);
      const kept = turn(sm, 720);
      sm.appendCompaction("summary of earlier turns", kept, 12345);
      turn(sm, 721);
      const reads = vi.spyOn(fs, "readSync");
      const one = await history({ limit: 1 });
      const sixteen = await history({ limit: 16 });
      const bytes = reads.mock.results.reduce(
        (n, r) => n + (r.type === "return" ? Number(r.value) : 0),
        0,
      );
      reads.mockRestore();
      expect(one.cursor.epoch).toBe(first.cursor.epoch);
      expect(one.cursor.lastSeq).toBe(first.cursor.lastSeq + 5);
      expect(one.cursor.userRowsBefore).toBe(722);
      expect(sixteen.messages.some((m) => m.__openclaw?.kind === "compaction")).toBe(true);
      expect(JSON.stringify(one)).toBe(JSON.stringify(await history({ limit: 1 }, true)));
      expect(JSON.stringify(sixteen)).toBe(JSON.stringify(await history({ limit: 16 }, true)));
      const full = await history({});
      expect(full.messages).toHaveLength(200);
      expect(JSON.stringify(full)).toBe(JSON.stringify(await history({}, true)));
      expect(bytes).toBeLessThan(fs.statSync(file).size / 2);
    });
  });

  it("keeps the complete CLI merge and yields between slices of the local prewarm", async () => {
    await withTranscript(async ({ file }) => {
      // Only the structural index is warm. The two requests should share one local walk.
      const index = getTranscriptIndex(file);
      index.refresh();
      const walks = vi.spyOn(index, "allEntries");
      const scopes = mainThreadScopeState();
      const previous = scopes.slowSyncFloorMs;
      const saved = scopes.slowSync.splice(0);
      try {
        scopes.slowSyncFloorMs = 0;
        const [merged, concurrent] = await Promise.all([
          history({ limit: 40 }),
          history({ limit: 40 }),
        ]);
        expect(walks).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(concurrent)).toBe(JSON.stringify(merged));
        const local = scopes.slowSync.filter((s) => s.name === "chat.history (prewarm local read)");
        expect(merged.messages.some((m) => m.__openclaw?.importedFrom === "claude-cli")).toBe(true);
        expect(JSON.stringify(merged)).toBe(JSON.stringify(await history({ limit: 40 }, true)));
        expect(local.length).toBeGreaterThan(2);
        for (const params of [{ limit: 1 }, { limit: 16 }, {}]) {
          expect(JSON.stringify(await history(params))).toBe(
            JSON.stringify(await history(params, true)),
          );
        }
      } finally {
        scopes.slowSyncFloorMs = previous;
        scopes.slowSync.splice(0, scopes.slowSync.length, ...saved);
      }
    }, true);
  });
});
