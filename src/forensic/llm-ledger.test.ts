import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeLedgerBlob,
  decodeLedgerRequest,
  driverForGatewayClient,
  flushLedgerWrites,
  flushLedgerWritesSync,
  insertLedgerRow,
  noteSessionDriver,
  openLedger,
  readLedgerRequestText,
  recordLedgerCall,
  resetLedgerForTest,
  resolveDriver,
  withLedgerCompletion,
  wrapStreamFnWithLedger,
} from "./llm-ledger.js";

const flush = () => flushLedgerWrites();
const nextTurn = () => new Promise((r) => setImmediate(r));

let dir: string;
let dbPath: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "llm-ledger-"));
  dbPath = path.join(dir, "ledger.sqlite");
  process.env.OPENCLAW_LLM_LEDGER_PATH = dbPath;
  delete process.env.OPENCLAW_LLM_LEDGER;
  delete process.env.OPENCLAW_LLM_LEDGER_DEFAULT_DRIVER;
  delete process.env.OPENCLAW_LLM_LEDGER_PARTS;
  resetLedgerForTest();
});

afterEach(() => {
  resetLedgerForTest();
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

function rows() {
  const db = openLedger(dbPath);
  try {
    return db.prepare("SELECT * FROM calls ORDER BY id").all() as Array<Record<string, any>>;
  } finally {
    db.close();
  }
}

const model = { id: "grok-4.6", provider: "xai", api: "openai-completions" } as any;
const context = {
  systemPrompt: "be brief",
  messages: [{ role: "user", content: "hello", timestamp: 1 }],
  tools: [],
};
const reply = {
  role: "assistant",
  content: [{ type: "text", text: "hi" }],
  stopReason: "stop",
  usage: { input: 12, output: 3, cacheRead: 0, cacheWrite: 0 },
};

describe("wrapStreamFnWithLedger", () => {
  it("records the request, the response and the seat driver without touching the stream", async () => {
    noteSessionDriver("agent:main:main", { id: "ada", source: "seat" });
    const stream = createAssistantMessageEventStream();
    const wrapped = wrapStreamFnWithLedger((() => stream) as any, {
      source: "agent",
      runId: "r1",
      sessionKey: "agent:main:main",
    });
    const out = wrapped(model, context as any, {} as any);
    expect(out).toBe(stream);
    stream.push({ type: "done", reason: "stop", message: reply } as any);
    const seen: string[] = [];
    for await (const ev of stream) seen.push(ev.type);
    expect(seen).toEqual(["done"]);
    await flush();

    const [row] = rows();
    expect(row).toMatchObject({
      driver: "ada",
      driver_source: "seat",
      model: "grok-4.6",
      provider: "xai",
      outcome: "ok",
      input_tokens: 12,
      output_tokens: 3,
      origin_kind: "main",
    });
    expect(decodeLedgerBlob(row.request_gz)).toMatchObject({ systemPrompt: "be brief" });
    expect(decodeLedgerBlob(row.response_gz)).toMatchObject({ content: [{ text: "hi" }] });
  });

  it("records a thrown call as an error and rethrows it", async () => {
    const wrapped = wrapStreamFnWithLedger(
      (() => {
        throw new Error("boom");
      }) as any,
      { source: "agent", sessionKey: "agent:main:cron:nightly:run:1" },
    );
    expect(() => wrapped(model, context as any, {} as any)).toThrow("boom");
    await flush();
    expect(rows()[0]).toMatchObject({ outcome: "error", driver: "cron:nightly" });
  });

  it("does nothing when disabled", async () => {
    process.env.OPENCLAW_LLM_LEDGER = "off";
    const fn = (() => createAssistantMessageEventStream()) as any;
    expect(wrapStreamFnWithLedger(fn, { source: "agent" })).toBe(fn);
    await withLedgerCompletion({ source: "completion" }, context, async () => reply);
    await flush();
    expect(fs.existsSync(dbPath)).toBe(false);
  });
});

describe("drivers", () => {
  it("inherits the parent's driver, names crons and channel peers, then falls back", () => {
    noteSessionDriver("agent:main:main", { id: "ada", source: "seat" });
    expect(
      resolveDriver({ sessionKey: "agent:main:subagent:abc", spawnedBy: "agent:main:main" }),
    ).toEqual({
      id: "ada",
      source: "inherited:seat",
    });
    expect(resolveDriver({ sessionKey: "agent:main:cron:backup:run:9" }).id).toBe("cron:backup");
    expect(resolveDriver({ sessionKey: "agent:main:whatsapp:direct:+3460" })).toEqual({
      id: "whatsapp:direct:+3460",
      source: "channel",
    });
    expect(resolveDriver({ sessionKey: "agent:main:fractal-reflection:x" }).source).toBe("unknown");
    process.env.OPENCLAW_LLM_LEDGER_DEFAULT_DRIVER = "grace";
    expect(resolveDriver({ sessionKey: "agent:main:fractal-reflection:x" })).toEqual({
      id: "grace",
      source: "default",
    });
  });

  it("carries a session's last human driver across a restart via the ledger itself", async () => {
    noteSessionDriver("agent:main:tinker:t1", { id: "ada", source: "seat" });
    await withLedgerCompletion(
      { source: "completion", sessionKey: "agent:main:tinker:t1" },
      context,
      async () => reply,
    );
    await flush();
    resetLedgerForTest(); // forget the in-memory map, as a gateway restart would
    const db = openLedger(dbPath);
    try {
      expect(resolveDriver({ sessionKey: "agent:main:tinker:t1" }, db)).toEqual({
        id: "ada",
        source: "seat:carried",
      });
    } finally {
      db.close();
    }
  });

  it("maps a gateway client's seat to its operator", () => {
    const home = path.join(dir, "home");
    fs.mkdirSync(path.join(home, ".openclaw", "data", "seats"), { recursive: true });
    const seatsFile = path.join(home, ".openclaw", "data", "seats", "operators.json");
    fs.writeFileSync(
      seatsFile,
      JSON.stringify([{ deviceId: "seat-7", operatorId: "ada", displayName: "Ada" }]),
    );
    expect(driverForGatewayClient({ seatId: "seat-7" }, {}, home)).toEqual({
      id: "ada",
      source: "seat",
    });
    expect(driverForGatewayClient({ seatId: "stranger" }, {}, home)).toEqual({
      id: "stranger",
      source: "seat",
    });
    expect(driverForGatewayClient({ connect: { client: { id: "cli" } } }, {}, home)).toEqual({
      id: "client:cli",
      source: "client",
    });
  });
});

// Offload v2, R3: the bodies are compressed off the main thread (async zlib, one row at a time).
// The rows must be the same rows the synchronous path wrote, in the same order.
describe("asynchronous compression", () => {
  // A large body first, then small ones: with independent async jobs the small rows would land
  // first. Sizes in the range of a real call (a long system prompt and history).
  function callContext(i: number) {
    const turns = i === 0 ? 400 : 2;
    return {
      systemPrompt: `system prompt ${i} `.repeat(200),
      messages: Array.from({ length: turns }, (_, n) => ({
        role: n % 2 ? "assistant" : "user",
        content: `turn ${n} of call ${i}: ${"lorem ipsum dolor sit amet ".repeat(8)}`,
        timestamp: n,
      })),
      tools: [{ name: "exec", description: "run a command", parameters: { type: "object" } }],
    };
  }

  function record(count: number) {
    const contexts: Array<ReturnType<typeof callContext>> = [];
    for (let i = 0; i < count; i += 1) {
      const ctx = callContext(i);
      contexts.push(ctx);
      recordLedgerCall(
        { source: "completion", runId: `run-${i}`, sessionKey: "agent:main:cron:order:run:1" },
        ctx,
        Date.now(),
        { response: { ...reply, content: [{ type: "text", text: `answer ${i}` }] } },
      );
    }
    return contexts;
  }

  it("writes the rows in call order with the blobs the synchronous path writes", async () => {
    const contexts = record(5);
    await flush();
    const written = rows();
    expect(written.map((row) => row.run_id)).toEqual(contexts.map((_, i) => `run-${i}`));

    // The synchronous insert (the pre-R3 path, still used by the backfill) on the same row.
    const syncDb = openLedger(path.join(dir, "sync.sqlite"));
    try {
      for (const row of written) {
        const i = Number(String(row.run_id).slice("run-".length));
        insertLedgerRow(syncDb, {
          callId: row.call_id,
          source: row.source,
          startedAt: row.started_at,
          outcome: row.outcome,
          request: contexts[i],
          response: { ...reply, content: [{ type: "text", text: `answer ${i}` }] },
          driver: { id: row.driver, source: row.driver_source },
        });
      }
      const syncRows = syncDb.prepare("SELECT * FROM calls ORDER BY id").all() as Array<
        Record<string, any>
      >;
      expect(syncRows).toHaveLength(written.length);
      for (const [n, row] of written.entries()) {
        const twin = syncRows[n];
        expect(Buffer.from(row.request_gz).equals(Buffer.from(twin.request_gz))).toBe(true);
        expect(Buffer.from(row.response_gz).equals(Buffer.from(twin.response_gz))).toBe(true);
        expect(row.request_bytes).toBe(twin.request_bytes);
        expect(row.response_bytes).toBe(twin.response_bytes);
      }
    } finally {
      syncDb.close();
    }
    const expected = gzipSync(Buffer.from(JSON.stringify(contexts[0]), "utf8"));
    expect(Buffer.from(written[0].request_gz).equals(expected)).toBe(true);
  });

  it("writes every queued row at once, in order, when flushed synchronously (process exit)", async () => {
    record(4);
    await nextTurn(); // the rows are queued from a setImmediate
    flushLedgerWritesSync();
    expect(rows().map((row) => row.run_id)).toEqual(["run-0", "run-1", "run-2", "run-3"]);
    await flush(); // the compression that was in flight must not write its row a second time
    expect(rows()).toHaveLength(4);
  });

  it("keeps the order when a burst overflows the queue and is drained synchronously", async () => {
    record(40);
    await flush();
    const written = rows();
    expect(written).toHaveLength(40);
    expect(written.map((row) => row.run_id)).toEqual(
      Array.from({ length: 40 }, (_, i) => `run-${i}`),
    );
  });
});

describe("request parts (each text stored once)", () => {
  const sys = "You are Jarvis. ".repeat(300) + "Ünïcødé ✓ 🤖 \u2028 end";
  const tools = [
    { name: "exec", description: "run a command", parameters: { type: "object" } },
    {
      name: "read",
      description: "read a file",
      parameters: { type: "object", big: 12345678901234 },
    },
  ];
  // Turn n re-sends turns 0..n-1: the shape that makes the ledger grow.
  function turn(n: number) {
    return {
      systemPrompt: sys,
      messages: Array.from({ length: n + 1 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content:
          i === 1
            ? [undefined, { type: "text", text: 'quote " and \\ slash' }]
            : `turn ${i} ${"x".repeat(500)}`,
        timestamp: i,
      })),
      tools,
    };
  }
  const request = (ctx: unknown) => {
    const c = ctx as { systemPrompt?: unknown; messages?: unknown; tools?: unknown };
    return JSON.stringify({
      systemPrompt: c.systemPrompt ?? null,
      messages: c.messages ?? [],
      tools: c.tools ?? [],
    });
  };
  function record(ctxs: unknown[]) {
    ctxs.forEach((ctx, i) =>
      recordLedgerCall(
        { source: "completion", runId: `run-${i}`, sessionKey: "agent:main:main" },
        ctx,
        Date.now(),
        {
          response: { ...reply, content: [{ type: "text", text: `answer ${i}` }] },
        },
      ),
    );
  }
  function withDb<T>(fn: (db: ReturnType<typeof openLedger>) => T): T {
    const db = openLedger(dbPath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  it("is off by default: whole-text rows and no parts table", async () => {
    record([turn(0)]);
    await flush();
    withDb((db) => {
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'parts'").get(),
      ).toBeUndefined();
      const row = db.prepare("SELECT * FROM calls").get() as Record<string, any>;
      expect(row.request_parts).toBeUndefined();
      expect(gunzipSync(row.request_gz).toString("utf8")).toBe(request(turn(0)));
    });
  });

  it("stores each text once and rebuilds every request byte for byte", async () => {
    process.env.OPENCLAW_LLM_LEDGER_PARTS = "1";
    const ctxs = [turn(0), turn(1), turn(2), turn(3)];
    record(ctxs);
    await flush();
    withDb((db) => {
      const written = db.prepare("SELECT * FROM calls ORDER BY id").all() as Array<
        Record<string, any>
      >;
      expect(written.map((r) => r.run_id)).toEqual(["run-0", "run-1", "run-2", "run-3"]);
      for (const [i, row] of written.entries()) {
        expect(row.request_gz).toBeNull();
        const text = readLedgerRequestText(db, row);
        expect(text).toBe(request(ctxs[i]));
        expect(row.request_bytes).toBe(Buffer.byteLength(text as string));
        expect(decodeLedgerRequest(db, row)).toEqual(JSON.parse(request(ctxs[i])));
        const manifest = JSON.parse(gunzipSync(row.request_parts).toString("utf8"));
        expect(Object.keys(manifest)).toEqual(["v", "systemPrompt", "messages", "tools"]);
        expect(manifest.v).toBe(1);
        expect(manifest.messages).toHaveLength(i + 1);
      }
      // 1 system prompt + 2 tools + 4 distinct messages, however many times each was sent.
      const parts = db.prepare("SELECT * FROM parts ORDER BY id").all() as Array<
        Record<string, any>
      >;
      expect(parts).toHaveLength(7);
      for (const part of parts) {
        const text = gunzipSync(part.gz);
        expect(Buffer.from(part.hash).equals(createHash("sha256").update(text).digest())).toBe(
          true,
        );
        expect(part.bytes).toBe(text.length);
      }
      expect(parts.map((p) => p.kind)).toEqual([
        "systemPrompt",
        "messages",
        "tools",
        "tools",
        "messages",
        "messages",
        "messages",
      ]);
    });
    if (process.env.LEDGER_FIXTURE_OUT) {
      // Cross-language proof: the Python readers (ledger-segments.py, requests_scan.py) open this file.
      record([turn(4)]);
      await flush();
      resetLedgerForTest();
      fs.copyFileSync(dbPath, process.env.LEDGER_FIXTURE_OUT);
    }
  });

  it("reads old whole-text rows and new parts rows from the same file", async () => {
    record([turn(1)]);
    await flush();
    resetLedgerForTest();
    process.env.OPENCLAW_LLM_LEDGER_PARTS = "on";
    record([turn(2)]);
    await flush();
    withDb((db) => {
      const [oldRow, newRow] = db.prepare("SELECT * FROM calls ORDER BY id").all() as Array<
        Record<string, any>
      >;
      expect(oldRow.request_gz).not.toBeNull();
      expect(oldRow.request_parts).toBeNull();
      expect(newRow.request_gz).toBeNull();
      expect(readLedgerRequestText(db, oldRow)).toBe(request(turn(1)));
      expect(readLedgerRequestText(db, newRow)).toBe(request(turn(2)));
    });
  });

  it("writes the same rows on the synchronous exit path and under a burst", async () => {
    process.env.OPENCLAW_LLM_LEDGER_PARTS = "1";
    record([turn(0), turn(1), turn(2)]);
    await nextTurn();
    flushLedgerWritesSync();
    await flush();
    record(Array.from({ length: 40 }, (_, i) => turn(i % 5)));
    await flush();
    withDb((db) => {
      const written = db.prepare("SELECT * FROM calls ORDER BY id").all() as Array<
        Record<string, any>
      >;
      expect(written).toHaveLength(43);
      written.forEach((row, n) => {
        const ctx = n < 3 ? turn(n) : turn((n - 3) % 5);
        expect(readLedgerRequestText(db, row)).toBe(request(ctx));
      });
      expect((db.prepare("SELECT count(*) AS n FROM parts").get() as { n: number }).n).toBe(
        1 + 2 + 5,
      );
    });
  });

  it("refuses an unknown manifest and a missing part instead of returning a wrong text", async () => {
    process.env.OPENCLAW_LLM_LEDGER_PARTS = "1";
    record([turn(1)]);
    await flush();
    withDb((db) => {
      const row = db.prepare("SELECT * FROM calls").get() as Record<string, any>;
      const v2 = gzipSync(JSON.stringify({ v: 2, systemPrompt: 1, messages: [], tools: [] }));
      expect(() => readLedgerRequestText(db, { request_parts: v2 })).toThrow(
        /unknown request_parts/,
      );
      const extra = gzipSync(
        JSON.stringify({ v: 1, systemPrompt: 1, messages: [], tools: [], images: [] }),
      );
      expect(() => readLedgerRequestText(db, { request_parts: extra })).toThrow(
        /unknown request_parts/,
      );
      db.exec("DELETE FROM parts WHERE kind = 'tools'"); // a test file, never the ledger
      expect(() => readLedgerRequestText(db, row)).toThrow(/is missing/);
    });
  });

  it("falls back to the whole text when a request has another shape", async () => {
    process.env.OPENCLAW_LLM_LEDGER_PARTS = "1";
    record([{ systemPrompt: "s", messages: { not: "an array" }, tools: [] }]);
    await flush();
    withDb((db) => {
      const row = db.prepare("SELECT * FROM calls").get() as Record<string, any>;
      expect(row.request_parts).toBeNull();
      expect(gunzipSync(row.request_gz).toString("utf8")).toBe(
        request({ systemPrompt: "s", messages: { not: "an array" }, tools: [] }),
      );
    });
  });
});
