import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __testing,
  addChatQueueItem,
  CHAT_QUEUE_DELIVERY_GAP_MS,
  listChatQueue,
  removeChatQueueItem,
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
    const a = addChatQueueItem({ sessionKey: "agent:main:m", text: "draft" }).item;
    const b = addChatQueueItem({ sessionKey: "agent:main:m", text: "other" }).item;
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
});
