/**
 * FORK 2026-12-11 — the chat queue's methods (../chat-queue.ts): the Tinker UI's Queue button and the waiting list
 * above a mega-chat's composer. `chatQueue.list` is READ; add, update and remove are WRITE (method-scopes.ts).
 */
import {
  addChatQueueItem,
  ChatQueueError,
  listChatQueue,
  removeChatQueueItem,
  updateChatQueueItem,
} from "../chat-queue.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

type Params = {
  sessionKey?: unknown;
  id?: unknown;
  text?: unknown;
  model?: unknown;
  thinking?: unknown;
};

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export const chatQueueHandlers: GatewayRequestHandlers = {
  "chatQueue.list": async ({ params, respond }) => {
    const p = (params ?? {}) as Params;
    respond(true, { queues: listChatQueue(str(p.sessionKey)) });
  },
  "chatQueue.add": async ({ params, respond }) => {
    const p = (params ?? {}) as Params;
    const sessionKey = str(p.sessionKey);
    if (!sessionKey) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "chatQueue.add needs a sessionKey"),
      );
      return;
    }
    try {
      respond(
        true,
        addChatQueueItem({
          sessionKey,
          text: p.text,
          model: str(p.model),
          thinking: str(p.thinking),
        }),
      );
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, String((err as Error).message)),
      );
      if (!(err instanceof ChatQueueError)) {
        console.error("[chat-queue] add failed", err);
      }
    }
  },
  "chatQueue.update": async ({ params, respond }) => {
    const p = (params ?? {}) as Params;
    const sessionKey = str(p.sessionKey);
    const id = str(p.id);
    if (!sessionKey || !id) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "chatQueue.update needs a sessionKey and an id"),
      );
      return;
    }
    try {
      respond(true, updateChatQueueItem({ sessionKey, id, text: p.text }));
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, String((err as Error).message)),
      );
      if (!(err instanceof ChatQueueError)) {
        console.error("[chat-queue] update failed", err);
      }
    }
  },
  "chatQueue.remove": async ({ params, respond }) => {
    const p = (params ?? {}) as Params;
    const sessionKey = str(p.sessionKey);
    const id = str(p.id);
    if (!sessionKey || !id) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "chatQueue.remove needs a sessionKey and an id"),
      );
      return;
    }
    try {
      respond(true, removeChatQueueItem({ sessionKey, id }));
    } catch (err) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, String((err as Error).message)),
      );
      if (!(err instanceof ChatQueueError)) {
        console.error("[chat-queue] remove failed", err);
      }
    }
  },
};
