import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  addChatQueueItem,
  CHAT_QUEUE_DELIVERY_GAP_MS,
  listChatQueue,
  removeChatQueueItem,
  sendChatQueueItemNow,
  tickChatQueue,
  updateChatQueueItem,
} from "./chat-queue.js";

describe("chat queue", () => {
  let dir: string;
  let file: string;
  let now: number;
  let idle: boolean;
  let sent: Array<{ sessionKey: string; message: string; idempotencyKey: string; model?: string }>;
  let failSend: boolean;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatq-"));
    file = path.join(dir, "chat-queue.json");
    now = 1_000_000;
    idle = false;
    sent = [];
    failSend = false;
    __testing.setDeps({
      filePath: () => file,
      canonicalKey: (k) => (k.startsWith("agent:") ? k : `agent:main:${k}`),
      isIdle: () => idle,
      send: async (req) => {
        if (failSend) {
          throw new Error("gateway busy");
        }
        sent.push(req);
      },
      now: () => now,
    });
  });

  afterEach(() => {
    __testing.setDeps(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps prompts on disk under the canonical key, and they survive a reload", () => {
    addChatQueueItem({
      sessionKey: "tinker:mega",
      text: "first",
      model: "claude-code/claude-opus-5-5",
    });
    addChatQueueItem({ sessionKey: "agent:main:tinker:mega", text: "second" });
    __testing.setDeps({
      filePath: () => file,
      canonicalKey: (k) => (k.startsWith("agent:") ? k : `agent:main:${k}`),
    });
    const items = listChatQueue("tinker:mega")["agent:main:tinker:mega"];
    expect(items.map((i) => i.text)).toEqual(["first", "second"]);
    expect(items[0].model).toBe("claude-code/claude-opus-5-5");
  });

  it("edits and removes a waiting prompt, and refuses an empty one", () => {
    const a = addChatQueueItem({ sessionKey: "agent:main:m", text: "draft" }).item!;
    const b = addChatQueueItem({ sessionKey: "agent:main:m", text: "other" }).item!;
    updateChatQueueItem({ sessionKey: "agent:main:m", id: a.id, text: "final words" });
    expect(() =>
      updateChatQueueItem({ sessionKey: "agent:main:m", id: a.id, text: "  " }),
    ).toThrow();
    expect(removeChatQueueItem({ sessionKey: "agent:main:m", id: b.id }).removed).toBe(true);
    expect(listChatQueue("agent:main:m")["agent:main:m"].map((i) => i.text)).toEqual([
      "final words",
    ]);
    expect(() => addChatQueueItem({ sessionKey: "agent:main:m", text: "" })).toThrow();
  });

  it("sends nothing while the chat is busy, then one prompt after two idle ticks, in order", async () => {
    addChatQueueItem({ sessionKey: "agent:main:m", text: "one", thinking: "high" });
    addChatQueueItem({ sessionKey: "agent:main:m", text: "two" });
    expect(await tickChatQueue()).toEqual([]);
    idle = true;
    expect(await tickChatQueue()).toEqual([]); // first idle tick
    const first = await tickChatQueue(); // second idle tick
    expect(first).toHaveLength(1);
    expect(sent).toEqual([
      {
        sessionKey: "agent:main:m",
        message: "one",
        idempotencyKey: `chatq-${first[0]}`,
        thinking: "high",
      },
    ]);
    // The turn it started has the delivery gap to show up; nothing more goes meanwhile.
    expect(await tickChatQueue()).toEqual([]);
    expect(await tickChatQueue()).toEqual([]);
    now += CHAT_QUEUE_DELIVERY_GAP_MS;
    await tickChatQueue();
    await tickChatQueue();
    expect(sent.map((s) => s.message)).toEqual(["one", "two"]);
    expect(listChatQueue("agent:main:m")["agent:main:m"]).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({});
  });

  it("keeps a prompt first when the send fails", async () => {
    addChatQueueItem({ sessionKey: "agent:main:m", text: "one" });
    idle = true;
    failSend = true;
    await tickChatQueue();
    await tickChatQueue();
    expect(listChatQueue("agent:main:m")["agent:main:m"].map((i) => i.text)).toEqual(["one"]);
    failSend = false;
    await tickChatQueue();
    await tickChatQueue();
    expect(sent.map((s) => s.message)).toEqual(["one"]);
  });

  const M = "agent:main:m";
  const A = "3b0c7a52-6a0e-4c0a-9d65-0f6f3c1f7a01";
  const B = "3b0c7a52-6a0e-4c0a-9d65-0f6f3c1f7a02";
  const texts = () => listChatQueue(M)[M].map((i) => i.text);
  /** A new process on the same file. */
  const reload = (over: Parameters<typeof __testing.setDeps>[0] = {}) =>
    __testing.setDeps({
      filePath: () => file,
      canonicalKey: (k) => k,
      isIdle: () => idle,
      send: async (req) => void sent.push(req),
      now: () => now,
      ...over,
    });

  it("a replayed add is a no-op while it waits, and never undoes an edit", () => {
    addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    updateChatQueueItem({ sessionKey: M, id: A, text: "edited" });
    reload();
    const again = addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    expect(again.items.map((i) => i.text)).toEqual(["edited"]);
    expect(again.item?.id).toBe(A);
  });

  it("a replayed add after removal or delivery brings nothing back, across a reload", async () => {
    addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    addChatQueueItem({ sessionKey: M, id: B, text: "two" });
    removeChatQueueItem({ sessionKey: M, id: A });
    idle = true;
    await tickChatQueue();
    expect(await tickChatQueue()).toEqual([B]);
    reload();
    for (const id of [A, B]) {
      expect(addChatQueueItem({ sessionKey: M, id, text: "again" }).items).toEqual([]);
    }
    expect(sent.map((s) => s.message)).toEqual(["two"]);
  });

  it("a removal that overtakes its add wins", () => {
    removeChatQueueItem({ sessionKey: M, id: A });
    expect(addChatQueueItem({ sessionKey: M, id: A, text: "one" }).items).toEqual([]);
  });

  it("refuses an id that is no UUID or belongs to another chat", () => {
    expect(() => addChatQueueItem({ sessionKey: M, id: "x", text: "one" })).toThrow("UUID");
    addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    expect(() => addChatQueueItem({ sessionKey: "agent:main:n", id: A, text: "one" })).toThrow(
      "another chat",
    );
  });

  it("reads the file of the older gateway, and drops an old receipt", () => {
    const old = { id: "qabc", text: "old", createdAt: 1, updatedAt: 1 };
    const receipts = { [A]: { sessionKey: M, at: now - 31 * 86_400_000, how: "sent" } };
    fs.writeFileSync(file, JSON.stringify({ [M]: [old], _receipts: receipts }));
    reload();
    expect(texts()).toEqual(["old"]);
    addChatQueueItem({ sessionKey: M, id: B, text: "two" });
    removeChatQueueItem({ sessionKey: M, id: B });
    const disk = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(disk[M]).toEqual([old]);
    expect(Object.keys(disk._receipts)).toEqual([B]);
  });

  it("carries language, dictation and files to the send, and keeps the bytes off the answers", async () => {
    const extras = {
      uiLang: "es" as const,
      dictation: { lang: "es", engine: "w", heard: 1, unsure: [] },
      attachments: [{ type: "file", mimeType: "text/plain", fileName: "a.txt", content: "aGk=" }],
    };
    const { items } = addChatQueueItem({ sessionKey: M, id: A, text: "", ...extras });
    expect(items[0].attachments).toEqual([
      { type: "file", mimeType: "text/plain", fileName: "a.txt" },
    ]);
    reload();
    await sendChatQueueItemNow({ sessionKey: M, id: A });
    expect(sent).toEqual([{ sessionKey: M, message: "", idempotencyKey: `chatq-${A}`, ...extras }]);
  });

  it("sendNow goes into a busy chat out of order, once, and answers a repeat the same way", async () => {
    addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    const legacy = addChatQueueItem({ sessionKey: M, text: "two" }).item!;
    const answers = await Promise.all([
      sendChatQueueItemNow({ sessionKey: M, id: legacy.id }),
      sendChatQueueItemNow({ sessionKey: M, id: legacy.id }),
    ]);
    reload();
    answers.push(await sendChatQueueItemNow({ sessionKey: M, id: legacy.id }));
    for (const a of answers) {
      expect(a.items.map((i) => i.text)).toEqual(["one"]);
    }
    expect(sent.map((s) => s.idempotencyKey)).toEqual([`chatq-${legacy.id}`]);
    removeChatQueueItem({ sessionKey: M, id: A });
    await expect(sendChatQueueItemNow({ sessionKey: M, id: A })).rejects.toThrow("no longer");
  });

  it("sendNow and the drain share one delivery, locked against edits, and the next one waits", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    reload({
      send: async (req) => {
        sent.push(req);
        await gate;
      },
    });
    addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    addChatQueueItem({ sessionKey: M, id: B, text: "two" });
    idle = true;
    await tickChatQueue();
    const drain = tickChatQueue();
    const now1 = sendChatQueueItemNow({ sessionKey: M, id: A });
    const now2 = sendChatQueueItemNow({ sessionKey: M, id: B });
    expect(() => updateChatQueueItem({ sessionKey: M, id: B, text: "x" })).toThrow("right now");
    expect(() => removeChatQueueItem({ sessionKey: M, id: A })).toThrow("right now");
    await new Promise((r) => setImmediate(r));
    expect(sent.map((s) => s.message)).toEqual(["one"]);
    expect(await tickChatQueue()).toEqual([]);
    release();
    expect(await drain).toEqual([A]);
    await Promise.all([now1, now2]);
    expect(sent.map((s) => s.message)).toEqual(["one", "two"]);
    expect(texts()).toEqual([]);
  });

  it("the drain does not send an item sendNow took while another chat was being served", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    reload({
      send: async (req) => {
        sent.push(req);
        if (req.message === "slow") {
          await gate;
        }
      },
    });
    addChatQueueItem({ sessionKey: "agent:main:a", text: "slow" });
    addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    idle = true;
    await tickChatQueue();
    const drain = tickChatQueue();
    await sendChatQueueItemNow({ sessionKey: M, id: A });
    release();
    await drain;
    expect(sent.map((s) => s.message)).toEqual(["slow", "one"]);
  });

  it("a failed sendNow leaves the file as it was", async () => {
    addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    const before = fs.readFileSync(file, "utf8");
    failSend = true;
    await expect(sendChatQueueItemNow({ sessionKey: M, id: A })).rejects.toThrow("gateway busy");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    failSend = false;
    expect((await sendChatQueueItemNow({ sessionKey: M, id: A })).items).toEqual([]);
  });

  it("a failed write changes nothing, and a prompt already taken is not sent twice", async () => {
    addChatQueueItem({ sessionKey: M, id: A, text: "one" });
    const before = fs.readFileSync(file, "utf8");
    const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("disk full");
    });
    try {
      expect(() => addChatQueueItem({ sessionKey: M, id: B, text: "two" })).toThrow("disk full");
      expect(() => removeChatQueueItem({ sessionKey: M, id: A })).toThrow("disk full");
      await expect(sendChatQueueItemNow({ sessionKey: M, id: A })).rejects.toThrow("disk full");
    } finally {
      rename.mockRestore();
    }
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(["chat-queue.json"]);
    expect(texts()).toEqual(["one"]);
    await sendChatQueueItemNow({ sessionKey: M, id: A });
    expect(sent).toHaveLength(1);
    expect(texts()).toEqual([]);
  });

  it("keeps an unreadable file instead of writing an empty list over it", () => {
    fs.writeFileSync(file, "{ broken");
    reload();
    addChatQueueItem({ sessionKey: M, text: "one" });
    const aside = fs.readdirSync(dir).find((f) => f.includes("corrupt"))!;
    expect(fs.readFileSync(path.join(dir, aside), "utf8")).toBe("{ broken");
    fs.rmSync(file);
    fs.mkdirSync(file); // reading it now fails with EISDIR
    reload();
    expect(() => addChatQueueItem({ sessionKey: M, text: "two" })).toThrow("could not read");
  });
});
