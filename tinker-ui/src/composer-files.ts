// FORK 2026-12-04 — files dropped or pasted on the composer ride the next prompt as chat.send
// attachments; the gateway already
// offloads non-images into the workspace (chat-attachments.ts) and the agent reads the path.
// app.ts owns the DOM, FileReader and the send; this module holds the PURE rules (caps, the
// mark in the prompt, the payload shape), the same extraction as voice-recorder.ts.

/** Same ceiling as a voice recording: 17 MB decoded stays under the 25 MB websocket frame after base64. */
export const COMPOSER_FILE_MAX_BYTES = 17 * 1024 * 1024;

/** Many small files are fine; this is a UI cap, not a gateway one. */
export const COMPOSER_FILE_MAX_COUNT = 8;

/** Types a drop or paste still prefers; another type is accepted if it fits the size cap. */
export const COMPOSER_FILE_ACCEPT =
  ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.png,.jpg,.jpeg,.gif,.webp,.txt,.md,.csv,.zip";

export type ComposerFile = {
  id: number;
  name: string;
  mime: string;
  bytes: number;
  base64: string;
};

export function composerFileKind(name: string, mime: string): "image" | "file" {
  const kind = (mime || "").toLowerCase();
  if (kind.startsWith("image/")) {
    return "image";
  }
  if (kind) {
    return "file";
  }
  return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name) ? "image" : "file";
}

export function formatComposerFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 KB";
  }
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function composerFileTooBig(bytes: number, cap = COMPOSER_FILE_MAX_BYTES): boolean {
  return !Number.isFinite(bytes) || bytes <= 0 || bytes > cap;
}

export function composerFilesWouldExceed(params: {
  currentCount: number;
  addCount: number;
  currentBytes: number;
  addBytes: number;
  extraBytes?: number;
  maxCount?: number;
  maxBytes?: number;
}): string | null {
  const maxCount = params.maxCount ?? COMPOSER_FILE_MAX_COUNT;
  const maxBytes = params.maxBytes ?? COMPOSER_FILE_MAX_BYTES;
  if (params.currentCount + params.addCount > maxCount) {
    return `At most ${maxCount} files on one message.`;
  }
  if (params.currentBytes + params.addBytes + (params.extraBytes ?? 0) > maxBytes) {
    return `Those files are over ${formatComposerFileSize(maxBytes)} together.`;
  }
  return null;
}

const ONE_FILE_MARK = /\s*📎 .+ attached\.\s*$/u;
const MANY_FILES_MARK = /\s*📎 \d+ files attached: .+\.\s*$/u;
const FILE_ONLY_PROMPT = /^📎 .+ Read (this file|these files)\.\s*$/u;

/** A prompt with its file marks removed; "" for a files-only prompt. */
export function stripComposerFileMarks(text: string): string {
  return text
    .replace(MANY_FILES_MARK, "")
    .replace(ONE_FILE_MARK, "")
    .replace(FILE_ONLY_PROMPT, "")
    .trim();
}

/**
 * The text that goes to the gateway with the files, and that the user's bubble shows.
 * Typed text first, unchanged. With nothing typed, the line tells the agent to read the files.
 */
export function composerFilePromptText(typed: string, files: { name: string }[]): string {
  const names = files.map((f) => f.name.trim()).filter(Boolean);
  if (names.length === 0) {
    return stripComposerFileMarks(typed);
  }
  const mark =
    names.length === 1
      ? `📎 ${names[0]} attached.`
      : `📎 ${names.length} files attached: ${names.join(", ")}.`;
  const instruction = stripComposerFileMarks(typed);
  if (!instruction) {
    return `${mark} Read ${names.length === 1 ? "this file" : "these files"}.`;
  }
  return `${instruction}\n\n${mark}`;
}

export function attachmentForSend(file: ComposerFile): {
  type: "image" | "file";
  mimeType: string;
  fileName: string;
  content: string;
} {
  return {
    type: composerFileKind(file.name, file.mime),
    mimeType: file.mime || "application/octet-stream",
    fileName: file.name,
    content: file.base64,
  };
}
