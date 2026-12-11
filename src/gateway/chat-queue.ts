/**
 * FORK 2026-12-11 (a Queue button for mega-chats). The chat queue: prompts the owner wrote for a chat
 * that is busy, held by the GATEWAY until that chat is idle, then sent one at a time as his own typed prompt.
 *
 * Not the prompt queue of prompt-queue.md. That one is what happens to a prompt SENT while a turn runs (steered into
 * it, or backlogged behind it), and the owner cannot change it once sent. Here nothing is sent until the chat is idle:
 * an item can still be edited or removed, and it starts its own turn.
 *
 * - The list lives on disk (<stateDir>/chat-queue.json, written whole through a temp file and a rename), so a page
 *   reload and a gateway restart keep it.
 * - Idle is what the session row reports: no live run in the run set and no prompt the reply pipeline still holds
 *   (deriveSessionPendingPrompts), under the row key and the holder key, and no reply operation. It must hold on two
 *   ticks in a row, and a chat that just received an item waits DELIVERY_GAP_MS, so the turn that item starts is seen
 *   before the next one goes.
 * - Delivery is a loopback `chat.send` (the lane every wake uses: limit-resume, unprompted-turn) with the item's
 *   model and effort pins, keyed `chatq-<id>` so a retry cannot start a second run. The item leaves the list only
 *   when the gateway took it; a failure leaves it at the head for the next tick.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { replyRunRegistry } from "../auto-reply/reply/reply-run-registry.js";
import { resolveStateDir } from "../config/paths.js";
import { getSessionRunLiveness } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveReplyHolderKey } from "./reply-registry-key.js";
import { deriveSessionPendingPrompts, loadSessionEntry } from "./session-utils.js";

const log = createSubsystemLogger("chat-queue");

export const CHAT_QUEUE_TICK_MS = 4_000;
/** After a boot, the chats the restart interrupted resume first. */
export const CHAT_QUEUE_BOOT_GRACE_MS = 45_000;
/** After a delivery, the turn it started has this long to show up in the run set. */
export const CHAT_QUEUE_DELIVERY_GAP_MS = 10_000;
export const CHAT_QUEUE_MAX_ITEMS = 50;
export const CHAT_QUEUE_MAX_TEXT = 100_000;

export type ChatQueueItem = {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** The tab's pins when he queued it, sent with the prompt as a typed send would. */
  model?: string;
  thinking?: string;
};

export type ChatQueueStore = Record<string, ChatQueueItem[]>;

export type ChatQueueDeps = {
  filePath: () => string;
  canonicalKey: (sessionKey: string) => string;
  isIdle: (sessionKey: string) => boolean;
  send: (req: {
    sessionKey: string;
    message: string;
    idempotencyKey: string;
    model?: string;
    thinking?: string;
  }) => Promise<void>;
  now: () => number;
};

function defaultCanonicalKey(sessionKey: string): string {
  try {
    return loadSessionEntry(sessionKey).canonicalKey || sessionKey;
  } catch {
    return sessionKey;
  }
}

/** Idle as the session row reports it: no live run, no held prompt, no reply operation, under both key forms. */
export function isChatIdle(sessionKey: string): boolean {
  const holderKey = resolveReplyHolderKey(sessionKey);
  for (const key of new Set([sessionKey, holderKey])) {
    if (getSessionRunLiveness(key).live) {
      return false;
    }
    if (replyRunRegistry.isActive(key)) {
      return false;
    }
  }
  const pending = deriveSessionPendingPrompts(sessionKey);
  return !pending || pending.length === 0;
}

async function defaultSend(req: Parameters<ChatQueueDeps["send"]>[0]): Promise<void> {
  const { callGateway } = await import("./call.js");
  await callGateway({
    method: "chat.send",
    params: {
      sessionKey: req.sessionKey,
      message: req.message,
      idempotencyKey: req.idempotencyKey,
      ...(req.model ? { model: req.model } : {}),
      ...(req.thinking ? { thinking: req.thinking } : {}),
    },
    timeoutMs: 30_000,
  });
}

const defaultDeps: ChatQueueDeps = {
  filePath: () => path.join(resolveStateDir(), "chat-queue.json"),
  canonicalKey: defaultCanonicalKey,
  isIdle: isChatIdle,
  send: defaultSend,
  now: () => Date.now(),
};

let deps: ChatQueueDeps = defaultDeps;
let cache: ChatQueueStore | null = null;
/** Per chat: the ticks in a row it was seen idle, and when it last received an item. */
const idleTicks = new Map<string, number>();
const lastDeliveredAt = new Map<string, number>();
const delivering = new Set<string>();
let timer: NodeJS.Timeout | null = null;
let bootTimer: NodeJS.Timeout | null = null;

function isItem(v: unknown): v is ChatQueueItem {
  const o = v as ChatQueueItem;
  return (
    !!o &&
    typeof o.id === "string" &&
    typeof o.text === "string" &&
    typeof o.createdAt === "number" &&
    typeof o.updatedAt === "number"
  );
}

function load(): ChatQueueStore {
  if (cache) {
    return cache;
  }
  const out: ChatQueueStore = {};
  try {
    const raw = JSON.parse(fs.readFileSync(deps.filePath(), "utf8")) as unknown;
    if (raw && typeof raw === "object") {
      for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
        if (Array.isArray(list)) {
          const items = list.filter(isItem);
          if (items.length) {
            out[key] = items;
          }
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`[chat-queue] could not read ${deps.filePath()}: ${String(err)}`);
    }
  }
  cache = out;
  return out;
}

function save(store: ChatQueueStore): void {
  const file = deps.filePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export class ChatQueueError extends Error {}

export function listChatQueue(sessionKey?: string): ChatQueueStore {
  const store = load();
  if (!sessionKey) {
    return structuredClone(store);
  }
  const key = deps.canonicalKey(sessionKey);
  return { [key]: structuredClone(store[key] ?? []) };
}

function cleanText(text: unknown): string {
  if (typeof text !== "string" || !text.trim()) {
    throw new ChatQueueError("the prompt is empty");
  }
  if (text.length > CHAT_QUEUE_MAX_TEXT) {
    throw new ChatQueueError(`the prompt is longer than ${CHAT_QUEUE_MAX_TEXT} characters`);
  }
  return text;
}

export function addChatQueueItem(params: {
  sessionKey: string;
  text: unknown;
  model?: string;
  thinking?: string;
}): { sessionKey: string; item: ChatQueueItem; items: ChatQueueItem[] } {
  const text = cleanText(params.text);
  const key = deps.canonicalKey(params.sessionKey);
  const store = load();
  const list = store[key] ?? [];
  if (list.length >= CHAT_QUEUE_MAX_ITEMS) {
    throw new ChatQueueError(`this chat already has ${CHAT_QUEUE_MAX_ITEMS} prompts waiting`);
  }
  const t = deps.now();
  const item: ChatQueueItem = {
    id: `q${t.toString(36)}${crypto.randomBytes(3).toString("hex")}`,
    text,
    createdAt: t,
    updatedAt: t,
    ...(params.model ? { model: params.model } : {}),
    ...(params.thinking ? { thinking: params.thinking } : {}),
  };
  store[key] = [...list, item];
  save(store);
  log.info(`[chat-queue] queued ${item.id} on ${key} (${store[key].length} waiting)`);
  return { sessionKey: key, item, items: structuredClone(store[key]) };
}

export function updateChatQueueItem(params: { sessionKey: string; id: string; text: unknown }): {
  sessionKey: string;
  items: ChatQueueItem[];
} {
  const text = cleanText(params.text);
  const key = deps.canonicalKey(params.sessionKey);
  const store = load();
  const item = store[key]?.find((i) => i.id === params.id);
  if (!item) {
    throw new ChatQueueError("that prompt is no longer waiting (it was sent or removed)");
  }
  if (delivering.has(item.id)) {
    throw new ChatQueueError("that prompt is being sent right now");
  }
  item.text = text;
  item.updatedAt = deps.now();
  save(store);
  return { sessionKey: key, items: structuredClone(store[key]) };
}

export function removeChatQueueItem(params: { sessionKey: string; id: string }): {
  sessionKey: string;
  removed: boolean;
  items: ChatQueueItem[];
} {
  const key = deps.canonicalKey(params.sessionKey);
  const store = load();
  const list = store[key] ?? [];
  if (list.some((i) => i.id === params.id && delivering.has(i.id))) {
    throw new ChatQueueError("that prompt is being sent right now");
  }
  const next = list.filter((i) => i.id !== params.id);
  const removed = next.length !== list.length;
  if (removed) {
    if (next.length) {
      store[key] = next;
    } else {
      delete store[key];
    }
    save(store);
  }
  return { sessionKey: key, removed, items: structuredClone(next) };
}

/** One pass: each chat with a waiting prompt that has been idle two ticks in a row gets its first item. */
export async function tickChatQueue(): Promise<string[]> {
  const store = load();
  const sent: string[] = [];
  for (const key of [...idleTicks.keys()]) {
    if (!store[key]) {
      idleTicks.delete(key);
    }
  }
  for (const [key, list] of Object.entries(store)) {
    const item = list[0];
    if (!item || delivering.has(item.id)) {
      continue;
    }
    if (deps.now() - (lastDeliveredAt.get(key) ?? 0) < CHAT_QUEUE_DELIVERY_GAP_MS) {
      idleTicks.set(key, 0);
      continue;
    }
    let idle = false;
    try {
      idle = deps.isIdle(key);
    } catch (err) {
      log.warn(`[chat-queue] idle check failed on ${key}: ${String(err)}`);
    }
    const ticks = idle ? (idleTicks.get(key) ?? 0) + 1 : 0;
    idleTicks.set(key, ticks);
    if (ticks < 2) {
      continue;
    }
    delivering.add(item.id);
    try {
      await deps.send({
        sessionKey: key,
        message: item.text,
        idempotencyKey: `chatq-${item.id}`,
        ...(item.model ? { model: item.model } : {}),
        ...(item.thinking ? { thinking: item.thinking } : {}),
      });
      lastDeliveredAt.set(key, deps.now());
      idleTicks.set(key, 0);
      const fresh = load();
      const rest = (fresh[key] ?? []).filter((i) => i.id !== item.id);
      if (rest.length) {
        fresh[key] = rest;
      } else {
        delete fresh[key];
      }
      save(fresh);
      sent.push(item.id);
      log.info(`[chat-queue] sent ${item.id} into ${key} (${rest.length} still waiting)`);
    } catch (err) {
      log.warn(
        `[chat-queue] sending ${item.id} into ${key} failed; it stays first: ${String(err)}`,
      );
    } finally {
      delivering.delete(item.id);
    }
  }
  return sent;
}

let ticking = false;
async function guardedTick(): Promise<void> {
  if (ticking) {
    return;
  }
  ticking = true;
  try {
    await tickChatQueue();
  } catch (err) {
    log.warn(`[chat-queue] tick failed: ${String(err)}`);
  } finally {
    ticking = false;
  }
}

/** Gateway boot: the drain starts after the boot grace, so interrupted chats resume before a queued prompt goes. */
export function startChatQueueDrain(): void {
  if (timer || bootTimer) {
    return;
  }
  const waiting = Object.values(load()).reduce((n, l) => n + l.length, 0);
  log.info(`[chat-queue] drain starts in ${CHAT_QUEUE_BOOT_GRACE_MS / 1000}s (${waiting} waiting)`);
  bootTimer = setTimeout(() => {
    bootTimer = null;
    timer = setInterval(() => void guardedTick(), CHAT_QUEUE_TICK_MS);
    timer.unref?.();
  }, CHAT_QUEUE_BOOT_GRACE_MS);
  bootTimer.unref?.();
}

export function stopChatQueueDrain(): void {
  if (bootTimer) {
    clearTimeout(bootTimer);
    bootTimer = null;
  }
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export const __testing = {
  setDeps(next: Partial<ChatQueueDeps> | null) {
    deps = next ? { ...defaultDeps, ...next } : defaultDeps;
    cache = null;
    idleTicks.clear();
    lastDeliveredAt.clear();
    delivering.clear();
  },
};
