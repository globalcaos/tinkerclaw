import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  SessionManager,
  SettingsManager,
} from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { consumeCompactionSafeguardCancelReason } from "../pi-hooks/compaction-safeguard-runtime.js";
import compactionEngramExtension from "./compaction-engram.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function compactWith(messages: unknown[]): Promise<unknown> {
  let handler: Handler | undefined;
  const api = {
    on: (name: string, fn: Handler) => {
      if (name === "session_before_compact") {
        handler = fn;
      }
    },
  };
  compactionEngramExtension()(api as never);
  return handler!(
    {
      preparation: {
        messagesToSummarize: messages,
        turnPrefixMessages: [],
        tokensBefore: 1000,
        firstKeptEntryId: "kept",
      },
    },
    { sessionManager: {} },
  );
}

const user = (text: string) => ({ role: "user", content: text });
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const toolOnly = () => ({
  role: "assistant",
  content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { cmd: "ls" } }],
});
const toolResult = (text: string) => ({
  role: "toolResult",
  toolName: "bash",
  content: [{ type: "text", text }],
});

describe("compaction-engram archive", () => {
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "compaction-engram-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  function archive(): Array<{ id: string; kind: string; content: string }> {
    const file = join(home, ".openclaw", "engram", "events", "compaction.jsonl");
    if (!existsSync(file)) {
      return [];
    }
    return readFileSync(file, "utf-8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  it("archives each distinct message once across overlapping compactions", async () => {
    await compactWith([user("fix the build"), assistant("on it"), toolResult("ok")]);
    expect(archive()).toHaveLength(3);
    // The next compaction re-sends the earlier messages plus new ones, as pi does.
    await compactWith([
      user("fix the build"),
      assistant("on it"),
      toolResult("ok"),
      user("thanks"),
      assistant("on it"),
    ]);
    const rows = archive();
    expect(rows.map((r) => r.content)).toEqual(["fix the build", "on it", "ok", "thanks"]);
  });

  it("does not archive the empty text of a tool-call-only turn", async () => {
    await compactWith([user("list files"), toolOnly(), toolResult("a.ts"), toolOnly()]);
    expect(archive().map((r) => r.content)).toEqual(["list files", "a.ts"]);
  });

  it("still returns a summary when every message is empty", async () => {
    const result = (await compactWith([toolOnly(), toolOnly()])) as {
      compaction: { summary: string };
    };
    expect(typeof result.compaction.summary).toBe("string");
    expect(archive()).toHaveLength(0);
  });
});

/**
 * FORK 2026-12-21 (bug compaction-gate-counts-everything): pi's REAL session and extension runner, no
 * mock. A decline used to hand the compaction back to pi, which called the model; the server here
 * counts such calls.
 */
describe("compaction-engram inside pi's own session", () => {
  let home: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    savedHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "compaction-engram-pi-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  async function compactReal(fill: (sm: SessionManager) => void) {
    let modelCalls = 0;
    const server = createServer((_req, res) => {
      modelCalls++;
      res.writeHead(400).end("{}");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    const model = {
      id: "m",
      name: "m",
      api: "anthropic-messages",
      provider: "claude-code",
      baseUrl: `http://127.0.0.1:${port}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 1000,
    } as never;
    const authStorage = AuthStorage.inMemory();
    authStorage.setRuntimeApiKey("claude-code", "test");
    const settingsManager = SettingsManager.inMemory();
    const sessionManager = SessionManager.inMemory(home);
    fill(sessionManager);
    const resourceLoader = new DefaultResourceLoader({
      cwd: home,
      agentDir: home,
      settingsManager,
      extensionFactories: [compactionEngramExtension()],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: home,
      agentDir: home,
      authStorage,
      modelRegistry: ModelRegistry.inMemory(authStorage),
      model,
      sessionManager,
      settingsManager,
      resourceLoader,
    });
    const before = sessionManager.getEntries().length;
    try {
      const result = await session.compact().then(
        (r) => ({ summary: r.summary }),
        (err: unknown) => ({ error: String(err) }),
      );
      return {
        result,
        modelCalls,
        added: sessionManager.getEntries().length - before,
        reason: consumeCompactionSafeguardCancelReason(sessionManager),
      };
    } finally {
      session.dispose();
      server.closeAllConnections();
      server.close();
    }
  }
  const said = (text: string) => ({ role: "user", content: text, timestamp: 1 }) as never;

  it("cancels, says why and calls no model when all there is stays kept", async () => {
    const run = await compactReal((sm) => {
      const kept = sm.appendMessage(said("short"));
      sm.appendCompaction("earlier", kept, 10);
      sm.appendMessage(said("also short"));
    });
    expect(run.result).toEqual({ error: "Error: Compaction cancelled" });
    expect(run.reason).toMatch(/^Nothing to compact/);
    expect(run.modelCalls).toBe(0);
    expect(run.added).toBe(0);
  });

  it("folds what is older than the kept part, still without a model", async () => {
    const run = await compactReal((sm) => {
      for (let i = 0; i < 4; i++) {
        sm.appendMessage(said(`${i} ${"word ".repeat(12_000)}`));
      }
    });
    expect(run.result).toHaveProperty("summary");
    expect(run.modelCalls).toBe(0);
    expect(run.added).toBe(1);
  });
});
