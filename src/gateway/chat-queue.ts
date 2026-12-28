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
 * - FORK 2026-12-27: sendNow takes any waiting item through that same delivery without the idle wait. chat.send then
 *   treats it as a typed prompt: steered into a running turn, or a turn of its own. Deliveries are serialized per chat
 *   and shared per item, so a double click or a tick that got there first sends once.
 * - An item the page named (a UUID) leaves a receipt in the same file, in the same write that takes it off the list.
 *   A replayed add whose first answer was lost is then a no-op even after the prompt was sent or removed. Receipts sit
 *   under RECEIPTS_KEY as an object, which an older gateway skips (it reads arrays only).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { replyRunRegistry } from "../auto-reply/reply/reply-run-registry.js";
import { resolveStateDir } from "../config/paths.js";
import { getSessionRunLiveness } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ChatSendDictation } from "./chat-dictation.js";
import type { ChatSendUiLang } from "./chat-ui-lang.js";
import { resolveReplyHolderKey } from "./reply-registry-key.js";
import {
  normalizeRpcAttachmentsToChatAttachments,
  type RpcAttachmentInput,
} from "./server-methods/attachment-normalize.js";
import { deriveSessionPendingPrompts, loadSessionEntry } from "./session-utils.js";

const log = createSubsystemLogger("chat-queue");

export const CHAT_QUEUE_TICK_MS = 4_000;
/** After a boot, the chats the restart interrupted resume first. */
export const CHAT_QUEUE_BOOT_GRACE_MS = 45_000;
/** After a delivery, the turn it started has this long to show up in the run set. */
export const CHAT_QUEUE_DELIVERY_GAP_MS = 10_000;
export const CHAT_QUEUE_MAX_ITEMS = 50;
export const CHAT_QUEUE_MAX_TEXT = 100_000;
/** All waiting attachments together, as serialized characters: every change rewrites the whole file. */
export const CHAT_QUEUE_MAX_ATTACHMENT_CHARS = 40 * 1024 * 1024;
export const CHAT_QUEUE_RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 5_000;
const RECEIPTS_KEY = "_receipts";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a typed chat.send carries besides its text and pins, in chat.send's own shapes. */
type ChatQueueExtras = {
  uiLang?: ChatSendUiLang;
  dictation?: ChatSendDictation;
  attachments?: RpcAttachmentInput[];
};

export type ChatQueueItem = {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** The tab's pins when he queued it, sent with the prompt as a typed send would. */
  model?: string;
  thinking?: string;
} & ChatQueueExtras;

export type ChatQueueStore = Record<string, ChatQueueItem[]>;

type Receipt = { sessionKey: string; at: number; how: "sent" | "removed" };
type QueueState = { queues: ChatQueueStore; receipts: Record<string, Receipt> };

export type ChatQueueDeps = {
  filePath: () => string;
  canonicalKey: (sessionKey: string) => string;
  isIdle: (sessionKey: string) => boolean;
  send: (
    req: {
      sessionKey: string;
      message: string;
      idempotencyKey: string;
      model?: string;
      thinking?: string;
    } & ChatQueueExtras,
  ) => Promise<void>;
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

function extrasOf(from: ChatQueueExtras): ChatQueueExtras {
  return {
    ...(from.uiLang ? { uiLang: from.uiLang } : {}),
    ...(from.dictation ? { dictation: from.dictation } : {}),
    ...(from.attachments?.length ? { attachments: from.attachments } : {}),
  };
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
      ...extrasOf(req),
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
let cache: QueueState | null = null;
/** Per chat: the ticks in a row it was seen idle, and when it last received an item. */
const idleTicks = new Map<string, number>();
const lastDeliveredAt = new Map<string, number>();
/** Per item, the delivery under way; per chat, the end of its line of deliveries. */
const delivering = new Map<string, Promise<void>>();
const deliveryTail = new Map<string, Promise<void>>();
/** Taken by chat.send, but the list could not be saved without it yet. Never sent again. */
const accepted = new Set<string>();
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

function isReceipt(v: unknown): v is Receipt {
  const o = v as Receipt;
  return !!o && typeof o.sessionKey === "string" && typeof o.at === "number" && !!o.how;
}

function load(): QueueState {
  if (cache) {
    return cache;
  }
  const file = deps.filePath();
  const out: QueueState = { queues: {}, receipts: {} };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      cache = out;
      return out;
    }
    // Not cached: an empty list here would overwrite the waiting prompts at the next save.
    throw new Error(`could not read the chat queue: ${String(err)}`, { cause: err });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    const aside = `${file}.corrupt-${deps.now()}`;
    fs.renameSync(file, aside);
    log.warn(`[chat-queue] ${file} is not JSON, kept as ${aside}: ${String(err)}`);
  }
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        const items = value.filter(isItem);
        if (items.length) {
          out.queues[key] = items;
        }
      } else if (key === RECEIPTS_KEY && value && typeof value === "object") {
        for (const [id, receipt] of Object.entries(value)) {
          if (isReceipt(receipt)) {
            out.receipts[id] = receipt;
          }
        }
      }
    }
  }
  cache = out;
  return out;
}

/** Disk first, memory after: a failed write leaves both as they were. */
function commit(next: QueueState): void {
  const file = deps.filePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const body = {
    ...next.queues,
    ...(Object.keys(next.receipts).length ? { [RECEIPTS_KEY]: next.receipts } : {}),
  };
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  cache = next;
}

function withList(state: QueueState, key: string, list: ChatQueueItem[]): QueueState {
  const queues = { ...state.queues };
  if (list.length) {
    queues[key] = list;
  } else {
    delete queues[key];
  }
  return { ...state, queues };
}

function withReceipt(state: QueueState, id: string, receipt: Receipt): QueueState {
  const fresh = Object.entries(state.receipts)
    .filter(([, r]) => receipt.at - r.at < CHAT_QUEUE_RECEIPT_TTL_MS)
    .slice(-(MAX_RECEIPTS - 1));
  return { ...state, receipts: { ...Object.fromEntries(fresh), [id]: receipt } };
}

/** What the page gets: attachments by name and type only, their bytes stay in the gateway. */
function answerItems(list: readonly ChatQueueItem[] | undefined): ChatQueueItem[] {
  return (list ?? []).map((item) =>
    structuredClone({
      ...item,
      ...(item.attachments
        ? {
            attachments: normalizeRpcAttachmentsToChatAttachments(item.attachments).map(
              ({ type, mimeType, fileName }) => ({ type, mimeType, fileName }),
            ),
          }
        : {}),
    }),
  );
}

export class ChatQueueError extends Error {}

export function listChatQueue(sessionKey?: string): ChatQueueStore {
  const { queues } = load();
  if (!sessionKey) {
    return Object.fromEntries(Object.entries(queues).map(([k, list]) => [k, answerItems(list)]));
  }
  const key = deps.canonicalKey(sessionKey);
  return { [key]: answerItems(queues[key]) };
}

function cleanText(text: unknown, attachments?: RpcAttachmentInput[]): string {
  const hasFiles = normalizeRpcAttachmentsToChatAttachments(attachments).length > 0;
  if (typeof text !== "string" || (!text.trim() && !hasFiles)) {
    throw new ChatQueueError("the prompt is empty");
  }
  if (text.length > CHAT_QUEUE_MAX_TEXT) {
    throw new ChatQueueError(`the prompt is longer than ${CHAT_QUEUE_MAX_TEXT} characters`);
  }
  return text;
}

function attachmentChars(items: readonly ChatQueueItem[]): number {
  return items.reduce((n, i) => n + (i.attachments ? JSON.stringify(i.attachments).length : 0), 0);
}

/** `item` is absent when the add is a replay of a prompt that was already sent or removed. */
export function addChatQueueItem(
  params: {
    sessionKey: string;
    text: unknown;
    /** The page's own id (a UUID), the same on every replay of this add. */
    id?: string;
    model?: string;
    thinking?: string;
  } & ChatQueueExtras,
): { sessionKey: string; item?: ChatQueueItem; items: ChatQueueItem[] } {
  const key = deps.canonicalKey(params.sessionKey);
  const state = load();
  const list = state.queues[key] ?? [];
  const { id } = params;
  if (id !== undefined) {
    if (!UUID.test(id)) {
      throw new ChatQueueError("the prompt id must be a UUID");
    }
    // Before every other check: a replay must succeed on a list that filled up meanwhile, and never undo an edit.
    const holder =
      state.receipts[id]?.sessionKey ??
      Object.keys(state.queues).find((k) => state.queues[k].some((i) => i.id === id));
    if (holder !== undefined) {
      if (holder !== key) {
        throw new ChatQueueError("that prompt id belongs to another chat");
      }
      const items = answerItems(list);
      return { sessionKey: key, item: items.find((i) => i.id === id), items };
    }
  }
  const text = cleanText(params.text, params.attachments);
  if (list.length >= CHAT_QUEUE_MAX_ITEMS) {
    throw new ChatQueueError(`this chat already has ${CHAT_QUEUE_MAX_ITEMS} prompts waiting`);
  }
  const t = deps.now();
  const item: ChatQueueItem = {
    id: id ?? `q${t.toString(36)}${crypto.randomBytes(3).toString("hex")}`,
    text,
    createdAt: t,
    updatedAt: t,
    ...(params.model ? { model: params.model } : {}),
    ...(params.thinking ? { thinking: params.thinking } : {}),
    ...extrasOf(params),
  };
  if (
    item.attachments &&
    attachmentChars([...Object.values(state.queues).flat(), item]) > CHAT_QUEUE_MAX_ATTACHMENT_CHARS
  ) {
    throw new ChatQueueError("the waiting prompts already hold too many attachments");
  }
  const next = [...list, item];
  commit(withList(state, key, next));
  log.info(`[chat-queue] queued ${item.id} on ${key} (${next.length} waiting)`);
  const items = answerItems(next);
  return { sessionKey: key, item: items.at(-1), items };
}

export function updateChatQueueItem(params: { sessionKey: string; id: string; text: unknown }): {
  sessionKey: string;
  items: ChatQueueItem[];
} {
  const key = deps.canonicalKey(params.sessionKey);
  const state = load();
  const list = state.queues[key] ?? [];
  const item = list.find((i) => i.id === params.id);
  const text = cleanText(params.text, item?.attachments);
  if (!item || accepted.has(item.id)) {
    throw new ChatQueueError("that prompt is no longer waiting (it was sent or removed)");
  }
  if (delivering.has(item.id)) {
    throw new ChatQueueError("that prompt is being sent right now");
  }
  const next = list.map((i) => (i === item ? { ...i, text, updatedAt: deps.now() } : i));
  commit(withList(state, key, next));
  return { sessionKey: key, items: answerItems(next) };
}

export function removeChatQueueItem(params: { sessionKey: string; id: string }): {
  sessionKey: string;
  removed: boolean;
  items: ChatQueueItem[];
} {
  const { id } = params;
  const key = deps.canonicalKey(params.sessionKey);
  const state = load();
  const list = state.queues[key] ?? [];
  if (delivering.has(id)) {
    throw new ChatQueueError("that prompt is being sent right now");
  }
  const next = list.filter((i) => i.id !== id);
  const removed = next.length !== list.length;
  // A page id nobody knows is an add still on its way (or lost): its replay must not bring the prompt back.
  const elsewhere = Object.values(state.queues).some(
    (l) => l !== list && l.some((i) => i.id === id),
  );
  const receipt = UUID.test(id) && !state.receipts[id] && !elsewhere;
  if (removed || receipt) {
    const trimmed = withList(state, key, next);
    const how = accepted.has(id) ? "sent" : "removed";
    commit(receipt ? withReceipt(trimmed, id, { sessionKey: key, at: deps.now(), how }) : trimmed);
    accepted.delete(id);
  }
  return { sessionKey: key, removed, items: answerItems(next) };
}

async function deliverOne(key: string, id: string, keepReceipt: boolean): Promise<void> {
  const item = load().queues[key]?.find((i) => i.id === id);
  if (!item) {
    return;
  }
  if (!accepted.has(id)) {
    await deps.send({
      sessionKey: key,
      message: item.text,
      idempotencyKey: `chatq-${id}`,
      ...(item.model ? { model: item.model } : {}),
      ...(item.thinking ? { thinking: item.thinking } : {}),
      ...extrasOf(item),
    });
    accepted.add(id);
    lastDeliveredAt.set(key, deps.now());
    idleTicks.set(key, 0);
  }
  const state = load();
  const rest = (state.queues[key] ?? []).filter((i) => i.id !== id);
  const trimmed = withList(state, key, rest);
  commit(
    keepReceipt
      ? withReceipt(trimmed, id, { sessionKey: key, at: deps.now(), how: "sent" })
      : trimmed,
  );
  accepted.delete(id);
  log.info(`[chat-queue] sent ${id} into ${key} (${rest.length} still waiting)`);
}

/** The one way out of the list, for the drain and for sendNow. The item is locked from this call on. */
function deliver(key: string, id: string, keepReceipt = UUID.test(id)): Promise<void> {
  const running = delivering.get(id);
  if (running) {
    return running;
  }
  const run = (deliveryTail.get(key) ?? Promise.resolve())
    .then(() => deliverOne(key, id, keepReceipt))
    .finally(() => {
      delivering.delete(id);
      if (deliveryTail.get(key) === tail) {
        deliveryTail.delete(key);
      }
    });
  const tail = run.catch(() => {});
  delivering.set(id, run);
  deliveryTail.set(key, tail);
  return run;
}

/** Send a waiting prompt now, busy chat or not. Asked again after it went, it answers the same way. */
export async function sendChatQueueItemNow(params: {
  sessionKey: string;
  id: string;
}): Promise<{ sessionKey: string; items: ChatQueueItem[] }> {
  const { id } = params;
  const key = deps.canonicalKey(params.sessionKey);
  const state = load();
  if (state.queues[key]?.some((i) => i.id === id)) {
    await deliver(key, id, true);
  } else if (state.receipts[id]?.sessionKey !== key || state.receipts[id].how !== "sent") {
    throw new ChatQueueError("that prompt is no longer waiting (it was sent or removed)");
  }
  return { sessionKey: key, items: answerItems(load().queues[key]) };
}

/** One pass: each chat with a waiting prompt that has been idle two ticks in a row gets its first item. */
export async function tickChatQueue(): Promise<string[]> {
  const sent: string[] = [];
  for (const key of [...idleTicks.keys()]) {
    if (!load().queues[key]) {
      idleTicks.delete(key);
    }
  }
  for (const key of Object.keys(load().queues)) {
    // Read per chat: a send to an earlier chat takes time, and this list can change meanwhile.
    const item = load().queues[key]?.[0];
    if (!item || deliveryTail.has(key)) {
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
    try {
      await deliver(key, item.id);
      sent.push(item.id);
    } catch (err) {
      log.warn(
        `[chat-queue] sending ${item.id} into ${key} failed; it stays first: ${String(err)}`,
      );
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
  let waiting = "unread";
  try {
    waiting = String(Object.values(load().queues).flat().length);
  } catch (err) {
    log.warn(`[chat-queue] ${String(err)}; each tick tries again`);
  }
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
    deliveryTail.clear();
    accepted.clear();
  },
};
