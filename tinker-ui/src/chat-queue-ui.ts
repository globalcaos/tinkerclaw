/**
 * FORK 2026-12-11 (owner 12:14: a Queue button next to Send, for mega-chats). The pure half of the chat queue on the
 * page: the list of prompts waiting above the composer. The gateway holds the list (src/gateway/chat-queue.ts) and
 * sends the first one, as his typed prompt, when the mega-chat is idle; app.ts owns the button, the calls and the
 * static host #chatq-strip.
 */

export type ChatQueueItem = {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  model?: string;
  thinking?: string;
};

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The chat's list in a `chatQueue.*` answer, whatever key form the gateway filed it under. */
export function itemsFromAnswer(answer: unknown): ChatQueueItem[] {
  const a = answer as { items?: unknown; queues?: Record<string, unknown> } | null;
  if (Array.isArray(a?.items)) {
    return a.items as ChatQueueItem[];
  }
  if (a?.queues && typeof a.queues === "object") {
    const lists = Object.values(a.queues).filter(Array.isArray) as ChatQueueItem[][];
    return lists[0] ?? [];
  }
  return [];
}

/**
 * The strip: one row per waiting prompt, in sending order. A row shows its number and text with an edit (✎) and a
 * remove (✕) button; the row being edited shows a textarea with Save and Cancel. Empty list → "" (the host hides).
 */
export function chatQueueStripHtml(
  items: readonly ChatQueueItem[],
  editingId: string | null,
): string {
  if (!items.length) {
    return "";
  }
  const head = `<div class="chatq-head">⏳ ${items.length === 1 ? "1 prompt waits" : `${items.length} prompts wait`} for this chat to be idle</div>`;
  const rows = items
    .map((it, i) => {
      const n = `<span class="chatq-n">${i + 1}</span>`;
      if (it.id === editingId) {
        return (
          `<div class="chatq-item chatq-item--edit" data-chatq-id="${esc(it.id)}">${n}` +
          `<textarea class="chatq-edit" rows="3" aria-label="Edit the waiting prompt">${esc(it.text)}</textarea>` +
          `<span class="chatq-btns"><button type="button" class="chatq-save" data-chatq-act="save">Save</button>` +
          `<button type="button" class="chatq-cancel" data-chatq-act="cancel">Cancel</button></span></div>`
        );
      }
      return (
        `<div class="chatq-item" data-chatq-id="${esc(it.id)}">${n}` +
        `<span class="chatq-text" title="${esc(it.text)}">${esc(it.text)}</span>` +
        `<span class="chatq-btns"><button type="button" class="chatq-save" data-chatq-act="send" title="Add to the current turn">Send now</button>` +
        `<button type="button" class="chatq-btn" data-chatq-act="edit" title="Edit" aria-label="Edit">✎</button>` +
        `<button type="button" class="chatq-btn" data-chatq-act="remove" title="Remove" aria-label="Remove">✕</button></span></div>`
      );
    })
    .join("");
  return head + rows;
}
