import type { ChatSendDictation } from "../chat-dictation.js";
/**
 * FORK 2026-12-11 — the chat queue's methods (../chat-queue.ts): the Tinker UI's Queue button and the waiting list
 * above a mega-chat's composer. `chatQueue.list` is READ; add, update, remove and sendNow are WRITE (method-scopes.ts).
 */
import {
  addChatQueueItem,
  ChatQueueError,
  listChatQueue,
  removeChatQueueItem,
  sendChatQueueItemNow,
  updateChatQueueItem,
} from "../chat-queue.js";
import type { ChatSendUiLang } from "../chat-ui-lang.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateChatSendParams,
} from "../protocol/index.js";
import type { RpcAttachmentInput } from "./attachment-normalize.js";
import type { GatewayRequestHandlers } from "./types.js";

type Params = {
  sessionKey?: unknown;
  id?: unknown;
  text?: unknown;
  model?: unknown;
  thinking?: unknown;
  uiLang?: unknown;
  dictation?: unknown;
  attachments?: unknown;
};

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** chat.send's own schema decides, so nothing it would refuse waits in the list. */
function sendExtras(p: Params) {
  const extras = {
    ...(p.uiLang !== undefined ? { uiLang: p.uiLang } : {}),
    ...(p.dictation !== undefined ? { dictation: p.dictation } : {}),
    ...(p.attachments !== undefined ? { attachments: p.attachments } : {}),
  };
  if (
    !validateChatSendParams({ sessionKey: "main", message: "", idempotencyKey: "q", ...extras })
  ) {
    throw new ChatQueueError(
      `invalid chatQueue.add params: ${formatValidationErrors(validateChatSendParams.errors)}`,
    );
  }
  return extras as {
    uiLang?: ChatSendUiLang;
    dictation?: ChatSendDictation;
    attachments?: RpcAttachmentInput[];
  };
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
      if (p.id !== undefined && typeof p.id !== "string") {
        throw new ChatQueueError("the prompt id must be a UUID");
      }
      respond(
        true,
        addChatQueueItem({
          sessionKey,
          text: p.text,
          id: p.id,
          ...sendExtras(p),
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
  "chatQueue.sendNow": async ({ params, respond }) => {
    const p = (params ?? {}) as Params;
    const sessionKey = str(p.sessionKey);
    const id = str(p.id);
    if (!sessionKey || !id) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "chatQueue.sendNow needs a sessionKey and an id"),
      );
      return;
    }
    try {
      respond(true, await sendChatQueueItemNow({ sessionKey, id }));
    } catch (err) {
      const known = err instanceof ChatQueueError;
      respond(
        false,
        undefined,
        errorShape(
          known ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
          String((err as Error).message),
        ),
      );
      if (!known) {
        console.error("[chat-queue] sendNow failed", err);
      }
    }
  },
};
