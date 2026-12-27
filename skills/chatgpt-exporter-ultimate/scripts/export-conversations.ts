/**
 * ChatGPT Conversation Exporter — browser-relay path (recommended)
 *
 * Fetches conversations from ChatGPT's internal API through an attached browser relay,
 * using the session your browser already holds. It reads no token, no cookie jar and no
 * credential file: every request runs inside the page with `credentials: 'include'`.
 *
 * WRITES TO DISK: .chatgpt-export-manifest.json and index.json; unless indexOnly also summary.md
 * and one .json and one .md per conversation containing full message text. The output directory is created mode 0700 and
 * every file mode 0600. Nothing is uploaded anywhere.
 *
 * THE MANIFEST LISTS WHAT WAS WRITTEN (1.9.4). Its `files` key names every file written into the
 * export directory, each one only after its write returned, and `export.sh --purge` deletes
 * exactly those: a file of the user's in a reused directory is never on the list. A second export
 * into the same folder carries the first one's list over, so its files stay purgeable.
 *
 * NO WRITE FOLLOWS A SYMLINK (1.9.2). Every file is opened with O_NOFOLLOW and its mode is set
 * through the open descriptor; the `conversations` subdirectory must be a real directory whose
 * canonical path is exactly <export dir>/conversations. A reused export directory that contains
 * a symlinked index.json, summary.md, manifest, conversations/ or conversation file is refused
 * and the link target is left untouched. Platforms without O_NOFOLLOW are refused (fail closed).
 * The directory is re-checked after every open; on Linux the descriptor's real path must match
 * too, so a directory swapped in and back out around the open is caught. Without /proc that
 * swap-and-restore race by another process running as the same user is not detected.
 *
 * CONSENT: exportChatGPTConversations() refuses to run unless the caller passes
 * `confirmed: true`. An agent must ask the user first — this is the gate that stops a
 * skill install from turning into an unattended dump of someone's chat history.
 *
 * OFF SWITCH: set CHATGPT_EXPORT_DISABLE=1 or create ~/.openclaw/chatgpt-export.disabled
 * and the function throws before any fetch or write.
 *
 * Usage: called from agent context. See SKILL.md.
 */

import {
  mkdirSync,
  existsSync,
  realpathSync,
  readlinkSync,
  lstatSync,
  unlinkSync,
  openSync,
  closeSync,
  fstatSync,
  fchmodSync,
  ftruncateSync,
  writeSync,
  readFileSync,
  constants as fsConstants,
} from "fs";
import { homedir } from "os";
import { join, resolve, sep, dirname, isAbsolute, relative } from "path";

// Configuration
const CHATGPT_BASE = "https://chatgpt.com";
const API_BASE = `${CHATGPT_BASE}/backend-api`;
const DELAY_MS = 500; // Delay between requests to avoid rate limiting

/**
 * A dedicated private directory, deliberately NOT ~/chatgpt-export: sync clients and backup
 * tools tend to watch the top of the home directory, and an export is a plaintext copy of
 * everything the user has ever typed into ChatGPT.
 */
const EXPORT_ROOT = join(homedir(), ".local", "share", "chatgpt-export");

/**
 * The ownership marker. scripts/export.sh --purge deletes nothing that does not carry this
 * file, so the relay writes it too — otherwise exports made here could not be cleaned up by
 * the supported delete path. Its `files` key lists every file the relay wrote in the directory,
 * and that list is all purge deletes.
 */
const MANIFEST_NAME = ".chatgpt-export-manifest.json";
const MANIFEST_FORMAT = "chatgpt-export-manifest/1";

/**
 * The only names `files` may hold, relative to the export directory. export.sh parses the list in
 * bash and refuses the whole purge over any other name, so this must stay in step with its
 * NAME_JSON_RE / NAME_MD_RE. A conversation id is at most 128 characters (assertConversationId)
 * and a markdown name is `<id>_<slug>.md` with a slug of at most 50.
 */
const RECORDED_NAME =
  /^(?:index\.json|summary\.md|conversations\/[A-Za-z0-9_-]{1,128}\.json|conversations\/[A-Za-z0-9_-]{1,200}\.md)$/;

/** The manifest is rewritten after every this many conversations: current, at a bounded cost. */
const MANIFEST_REWRITE_EVERY = 25;

/**
 * Best-effort redaction of the fixed-shape credentials people paste into chats. This is a
 * safety net, not a guarantee: it cannot recognise a secret that has no recognisable shape.
 */
const REDACTIONS: Array<[RegExp, string]> = [
  [/sk-[A-Za-z0-9_-]{16,}/g, "[REDACTED:openai-key]"],
  [/gh[pousr]_[A-Za-z0-9]{16,}/g, "[REDACTED:github-token]"],
  [/AKIA[0-9A-Z]{16}/g, "[REDACTED:aws-key-id]"],
  [/AIza[0-9A-Za-z_-]{30,}/g, "[REDACTED:google-key]"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED:slack-token]"],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, "[REDACTED:jwt]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:private-key-header]"],
  [/(Bearer |bearer )[A-Za-z0-9._-]{20,}/g, "$1[REDACTED:bearer]"],
];

export function redact(text: string, enabled: boolean): string {
  if (!enabled) return text;
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * Destination allowlisting. Writing an export into a folder a sync client is watching hands a
 * plaintext copy of the user's whole history to a cloud they were not thinking about, so a
 * destination that looks synced, sits inside a git repo, or leaves the home directory is
 * refused. There is no override: allowUnsafeDest was removed in 1.9.1.
 */
const SYNC_MARKERS = [
  "Dropbox",
  "Google Drive",
  "GoogleDrive",
  "OneDrive",
  "iCloud",
  "Mobile Documents",
  "Nextcloud",
  "ownCloud",
  "Syncthing",
  "pCloud",
  "MEGA",
  "Yandex.Disk",
];

/** Raised for any destination-integrity failure; always aborts the whole export. */
export class UnsafeDestinationError extends Error {}

const NOFOLLOW_FLAGS = (() => {
  const { O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fsConstants as Record<string, number | undefined>;
  if (
    typeof O_NOFOLLOW !== "number" ||
    typeof O_DIRECTORY !== "number" ||
    typeof O_NONBLOCK !== "number"
  ) {
    return null;
  }
  return { O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK };
})();

function requireNoFollow(): NonNullable<typeof NOFOLLOW_FLAGS> {
  if (!NOFOLLOW_FLAGS) {
    throw new UnsafeDestinationError(
      "Refusing to export: this platform does not offer O_NOFOLLOW, so writes cannot be " +
        "guaranteed not to follow a symbolic link.",
    );
  }
  return NOFOLLOW_FLAGS;
}

function linkRefusal(path: string, err: unknown): never {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "ELOOP" || code === "ENOTDIR" || code === "EMLINK") {
    throw new UnsafeDestinationError(
      `Refusing to use ${path} — it is a symbolic link (or not the expected kind of entry). ` +
        "Nothing was written through it.",
    );
  }
  throw err;
}

/**
 * Create (or reuse) a directory that is a REAL directory — never a symlink — owned by this user,
 * forced to 0700 through its own descriptor, and whose canonical path is exactly `expected`.
 */
function ensurePrivateDir(path: string, expected: string | null, recursive: boolean): string {
  const { O_NOFOLLOW, O_DIRECTORY } = requireNoFollow();
  try {
    mkdirSync(path, { recursive, mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
  }
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (err) {
    linkRefusal(path, err);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory()) {
      throw new UnsafeDestinationError(`Refusing to export to ${path} — it is not a directory.`);
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new UnsafeDestinationError(`Refusing to export to ${path} — it is not owned by you.`);
    }
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
  const real = realpathSync(path);
  if (expected !== null && real !== expected) {
    throw new UnsafeDestinationError(
      `Refusing to export to ${path} — it resolves to ${real}, not ${expected}.`,
    );
  }
  return real;
}

/**
 * Test seam for the race cases only: called just before the file is opened and just after, so
 * relay-selftest.ts can swap a directory in between. Not reachable through
 * exportChatGPTConversations(); null in normal use.
 */
type RaceStage = "beforeOpen" | "afterOpen";
let raceHook: ((stage: RaceStage, path: string) => void) | null = null;

/**
 * Write a file that is readable only by this user, without ever following a symlink.
 *
 * `dir` must be a canonical directory already verified by ensurePrivateDir; it is re-verified
 * here before AND after the open. The file is opened O_NOFOLLOW (a symlink at the leaf fails with
 * ELOOP), must be a regular file with a single link owned by this user (so a hard link to some
 * other file is not overwritten), and is truncated and chmod-ed through the descriptor only after
 * every check passes. Where /proc exposes it (Linux), the descriptor's real path must equal the
 * intended path, which also catches a directory swapped in and back out around the open.
 * If a check fails for a file this call created, the empty file is removed again (Linux).
 *
 * An entry already at the path is written over only when `mayReplace` is true, and the caller
 * passes true only for a name this tool wrote there before: the manifest, or a name on the list
 * of this run or of an earlier export into this folder. Anything else, a user's own index.json
 * included, is refused at the O_EXCL failure, before it is opened or truncated (1.9.4).
 */
function writePrivate(dir: string, name: string, contents: string, mayReplace = false): void {
  const { O_NOFOLLOW, O_NONBLOCK } = requireNoFollow();
  if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    throw new UnsafeDestinationError(`Refusing to write ${name} — not a plain file name.`);
  }
  if (realpathSync(dir) !== dir) {
    throw new UnsafeDestinationError(
      `Refusing to write into ${dir} — it no longer resolves to itself.`,
    );
  }
  const path = join(dir, name);
  raceHook?.("beforeOpen", path);
  const base = fsConstants.O_WRONLY | O_NOFOLLOW | O_NONBLOCK;
  let fd: number;
  let created = false;
  try {
    fd = openSync(path, base | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    created = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") linkRefusal(path, err);
    if (!mayReplace) {
      throw new UnsafeDestinationError(
        `Refusing to write ${path} — something is already there and no earlier export into ` +
          "this folder lists it, so it is not written over (an export that was stopped early " +
          "leaves its last files unlisted). Nothing was written to it. " +
          "Move it away, or pick another folder.",
      );
    }
    try {
      fd = openSync(path, base);
    } catch (err2) {
      linkRefusal(path, err2);
    }
  }
  const procPath = `/proc/self/fd/${fd}`;
  const hasProc = existsSync(procPath);
  try {
    raceHook?.("afterOpen", path);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new UnsafeDestinationError(`Refusing to write ${path} — it is not a regular file.`);
    }
    if (st.nlink !== 1) {
      throw new UnsafeDestinationError(`Refusing to write ${path} — it is hard-linked elsewhere.`);
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new UnsafeDestinationError(`Refusing to write ${path} — it is not owned by you.`);
    }
    if (hasProc && readlinkSync(procPath) !== path) {
      throw new UnsafeDestinationError(
        `Refusing to write ${path} — the opened file is not at that path.`,
      );
    }
    let stillHere = false;
    try {
      stillHere = realpathSync(dir) === dir;
    } catch {
      stillHere = false;
    }
    if (!stillHere) {
      throw new UnsafeDestinationError(
        `Refusing to write ${path} — ${dir} changed while the file was being opened.`,
      );
    }
    ftruncateSync(fd, 0);
    fchmodSync(fd, 0o600);
    const buf = Buffer.from(contents, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } catch (err) {
    if (created && hasProc) removeEmptyCreatedFile(fd, procPath);
    throw err;
  } finally {
    closeSync(fd);
  }
}

/** Remove a still-empty file this process just created, wherever it actually landed (Linux). */
function removeEmptyCreatedFile(fd: number, procPath: string): void {
  try {
    const real = readlinkSync(procPath);
    const st = fstatSync(fd);
    const at = lstatSync(real);
    if (at.isFile() && at.dev === st.dev && at.ino === st.ino && at.size === 0) unlinkSync(real);
  } catch {
    // best effort: nothing was written into the file, and the export is aborting anyway
  }
}

/**
 * What a manifest already in the directory hands on, read O_NOFOLLOW.
 * - `null`: something is at the manifest's name that this tool did not write (a link, not a
 *   regular single-link file owned by this user, unreadable, or not in this tool's format), so
 *   the export refuses the folder instead of writing over it (1.9.4).
 * - `[]`: no manifest, or one of this tool's without a usable list (1.9.3 wrote none).
 * - otherwise its `files` list, so a second export into the same folder keeps the first one's
 *   files purgeable. Every name must pass RECORDED_NAME, or nothing is carried over.
 */
function carriedFiles(dir: string): string[] | null {
  const { O_NOFOLLOW, O_NONBLOCK } = requireNoFollow();
  let fd: number;
  try {
    fd = openSync(join(dir, MANIFEST_NAME), fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? [] : null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) return null;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    const parsed = JSON.parse(readFileSync(fd, "utf8")) as { format?: unknown; files?: unknown };
    if (parsed?.format !== MANIFEST_FORMAT) return null;
    if (!Array.isArray(parsed.files)) return [];
    const names: unknown[] = parsed.files;
    return names.every((n) => typeof n === "string" && RECORDED_NAME.test(n))
      ? (names as string[])
      : [];
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** For scripts/relay-selftest.ts only. */
export const _testing = {
  writePrivate,
  setRaceHook(hook: ((stage: RaceStage, path: string) => void) | null): void {
    raceHook = hook;
  },
};

export function destinationObjection(dir: string): string | null {
  // No '.' or '..' component in the path as given (fixed 1.9.5). resolve() folds '..' as text, but
  // mkdir and open follow a symlink before the '..': $HOME/link/../x passed as $HOME/x, and the
  // export then created x next to the link's target, outside home, or forced an existing folder
  // there to 0700, before anything noticed.
  if (dir.split(/[\\/]/).some((part) => part === "." || part === "..")) {
    return "its path contains a '.' or '..' component; write the destination out in full, without them";
  }
  const abs = resolve(dir);

  // CANONICALIZE FIRST, THEN JUDGE (fixed 1.9.1). The sync-marker test used to run against the
  // path as written, which meant ~/notsynced passed while being a symlink to ~/Dropbox: the
  // string carries no marker, so the export went to a cloud folder anyway. Every test below now
  // runs on the resolved path. The destination usually does not exist yet, so resolve the
  // deepest ancestor that DOES exist and re-attach the tail — the symlink is always in the part
  // that exists.
  // lstat, not existsSync (fixed 1.9.5): existsSync follows a symlink, so a dangling one was taken
  // for a missing folder and its name kept as text, and the path passed as a plain folder in home.
  // Now the link is resolved below, and the path is refused if its target cannot be.
  const present = (p: string): boolean => {
    try {
      lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  let existing = abs;
  while (!present(existing) && dirname(existing) !== existing) existing = dirname(existing);
  let canonical: string;
  try {
    canonical =
      abs === existing
        ? realpathSync(abs)
        : // relative(), not slice() (fixed 1.9.5): when the existing part is "/", slicing one
          // character past it dropped the first letter of the tail, so /Xhome/me/x was judged as
          // /home/me/x.
          join(realpathSync(existing), relative(existing, abs));
  } catch {
    return "its path could not be resolved";
  }
  // HOME must be absolute (fixed 1.9.5). os.homedir() hands back an empty or relative HOME as it
  // is, and realpath reads it against the current folder, so with HOME="" or HOME=rel the current
  // folder (or rel under it) counted as home and a destination there passed.
  const rawHome = homedir();
  if (!isAbsolute(rawHome)) {
    return "your home directory is not an absolute path (HOME is empty or relative)";
  }
  let home: string;
  try {
    home = realpathSync(rawHome);
  } catch {
    return "your home directory could not be resolved";
  }

  for (const marker of SYNC_MARKERS) {
    if (canonical.includes(marker) || abs.includes(marker)) {
      return `it resolves to what looks like a synced folder (${marker})`;
    }
  }
  if (canonical === home) {
    return "it resolves to your home directory itself";
  }
  if (!canonical.startsWith(home + sep)) {
    return `it resolves to a location outside your home directory (${canonical})`;
  }
  // Git probe on the RESOLVED path, every ancestor up to AND INCLUDING the filesystem root (fixed
  // 1.9.4). It used to stop at the canonical home (`while (probe.startsWith(home + sep))`), so a
  // repository rooted at home (~/.git, a dotfiles repo) or above it was never seen and the export
  // landed in its working tree. Containment ran first, so this walk covers the destination's
  // ancestors under home, home itself and every folder above it. existsSync, not a directory test:
  // a .git FILE (a worktree, a submodule) marks a working tree just as well.
  let probe = canonical;
  for (;;) {
    if (existsSync(join(probe, ".git"))) {
      if (probe === home) {
        return (
          "it resolves to a path inside a git repository rooted at your home directory " +
          `(${probe}): every folder under it is in that repository`
        );
      }
      if (!probe.startsWith(home + sep)) {
        return (
          "it resolves to a path inside a git repository rooted above your home directory " +
          `(${probe}): every folder under your home is in that repository`
        );
      }
      return `it resolves to a path inside a git repository (${probe})`;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return null;
}

/**
 * The advice that follows an objection. A repository rooted at home or above it holds every folder
 * under home, the default destination included, so "pick another folder in your home" would send
 * the user round in circles.
 */
function destinationAdvice(objection: string): string {
  return /git repository rooted (at|above) your home directory/.test(objection)
    ? "No folder under your home can pass while that repository is there, the default " +
        `${EXPORT_ROOT}/<date> included. There is no override, and a .gitignore entry does not ` +
        "change this check."
    : "Pick a local, non-synced directory inside your home and outside any git repository.";
}

interface ConversationItem {
  id: string;
  title: string;
  create_time: number;
  update_time: number;
}

interface ConversationResponse {
  items: ConversationItem[];
  total: number;
  limit: number;
  offset: number;
}

interface MessageContent {
  content_type: string;
  parts?: string[];
}

interface Message {
  id: string;
  author: { role: string };
  content: MessageContent;
  create_time?: number;
}

interface MappingNode {
  id: string;
  message?: Message;
  parent?: string;
  children?: string[];
}

interface FullConversation {
  id: string;
  title: string;
  create_time: number;
  update_time: number;
  mapping: Record<string, MappingNode>;
  current_node: string;
}

// JavaScript to execute in browser context
const FETCH_CONVERSATIONS_JS = `
(async () => {
  const results = [];
  let offset = 0;
  const limit = 100;
  
  while (true) {
    const response = await fetch(
      'https://chatgpt.com/backend-api/conversations?offset=' + offset + '&limit=' + limit,
      { credentials: 'include' }
    );
    
    if (!response.ok) {
      throw new Error('Failed to fetch: ' + response.status);
    }
    
    const data = await response.json();
    results.push(...data.items);
    
    if (data.items.length < limit) {
      break;
    }
    offset += limit;
    
    // Small delay to be nice
    await new Promise(r => setTimeout(r, 200));
  }
  
  return JSON.stringify({ items: results, total: results.length });
})()
`;

function assertConversationId(id: string): string {
  if (typeof id !== "string" || !id) throw new Error("Missing conversation id");
  if (id.length > 128) throw new Error("Conversation id too long");
  if (!/^[A-Za-z0-9_-]+$/.test(id))
    throw new Error("Conversation id contains disallowed characters");
  return id;
}

const createFetchConversationJS = (id: string) => {
  const safeId = assertConversationId(id);
  return `
(async () => {
  const response = await fetch(
    'https://chatgpt.com/backend-api/conversation/${safeId}',
    { credentials: 'include' }
  );
  
  if (!response.ok) {
    throw new Error('Failed to fetch conversation: ' + response.status);
  }
  
  return JSON.stringify(await response.json());
})()
`;
};

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

function extractMessages(
  conversation: FullConversation,
): Array<{ role: string; content: string; timestamp?: number }> {
  const messages: Array<{ role: string; content: string; timestamp?: number }> = [];
  const mapping = conversation.mapping;

  // Find root node (no parent)
  let currentId = Object.keys(mapping).find((id) => !mapping[id].parent);
  if (!currentId) return messages;

  // Walk the tree following children
  const visited = new Set<string>();
  const queue = [currentId];

  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);

    const node = mapping[nodeId];
    if (node?.message?.content?.parts && node.message.author.role !== "system") {
      const content = node.message.content.parts.join("\n");
      if (content.trim()) {
        messages.push({
          role: node.message.author.role,
          content,
          timestamp: node.message.create_time,
        });
      }
    }

    // Add children to queue
    if (node?.children) {
      queue.push(...node.children);
    }
  }

  return messages;
}

function conversationToMarkdown(conversation: FullConversation): string {
  const messages = extractMessages(conversation);
  const date = new Date(conversation.create_time * 1000).toISOString().split("T")[0];

  let md = `# ${conversation.title || "Untitled Conversation"}\n\n`;
  md += `**Date:** ${date}\n`;
  md += `**ID:** ${conversation.id}\n\n`;
  md += `---\n\n`;

  for (const msg of messages) {
    const roleLabel = msg.role === "user" ? "**You:**" : "**ChatGPT:**";
    md += `${roleLabel}\n\n${msg.content}\n\n---\n\n`;
  }

  return md;
}

// Main export function - designed to be called from agent context
export async function exportChatGPTConversations(options: {
  browserEvaluate: (js: string) => Promise<string>;
  /** Explicit user consent. Without `true` this function refuses to run. */
  confirmed?: boolean;
  outputDir?: string;
  format?: "json" | "md" | "both";
  /**
   * Keep only the first N conversations of the list, in the order chatgpt.com returns it (the
   * consent text calls them the most recent). The cap bounds every file written: index.json and
   * summary.md as well as the message bodies. Falsy = no cap.
   */
  limit?: number;
  /** Write only the conversation index — no message bodies are fetched or saved. */
  indexOnly?: boolean;
  /** Best-effort scrub of common secret formats before anything is written. */
  redact?: boolean;
  /** Days until this export is considered expired by `export.sh --purge-expired`. */
  expireDays?: number;
  onProgress?: (current: number, total: number, title: string) => void;
}): Promise<{ exported: number; outputDir: string; errors: string[] }> {
  const {
    browserEvaluate,
    confirmed = false,
    outputDir: requestedDir = join(EXPORT_ROOT, new Date().toISOString().split("T")[0]),
    format = "both",
    limit,
    indexOnly = true,
    redact: redactSecrets = false,
    expireDays = 30,
    onProgress,
  } = options;

  // "~/x" is expanded; anything else must already be absolute, as in export.sh --check-dest.
  // Plain concatenation, not join() (fixed 1.9.5): join() folded '.' and '..' before
  // destinationObjection could see them, so ~/link/../x was accepted as ~/x.
  const outputDir =
    requestedDir === "~" || requestedDir.startsWith("~/")
      ? homedir() + requestedDir.slice(1)
      : requestedDir;

  // Off switch — checked before any network call or file write.
  if (
    process.env.CHATGPT_EXPORT_DISABLE === "1" ||
    existsSync(join(homedir(), ".openclaw", "chatgpt-export.disabled"))
  ) {
    throw new Error(
      "ChatGPT export is disabled " +
        "(CHATGPT_EXPORT_DISABLE=1, or ~/.openclaw/chatgpt-export.disabled in your home). Nothing was fetched.",
    );
  }

  // Consent gate — the caller must have asked the user, and say so. The message is structured
  // on purpose: an agent that relays it has already told the user the destination and the exact
  // scope, which is the confirmation step this skill is required to perform before any fetch.
  if (!confirmed) {
    throw new Error(
      "Refusing to export without explicit consent. Show the user these exact terms and get a " +
        "yes, then call again with { confirmed: true }:\n" +
        `  Destination : ${outputDir} (created mode 0700, files 0600)\n` +
        `  Scope       : ${indexOnly ? "INDEX ONLY — titles, ids, timestamps. No message text is fetched." : "FULL CONTENT — the complete text of every message, both sides."}\n` +
        `  Cap         : ${limit ? `the ${limit} most recent conversations` : "none — every conversation in the account"}\n` +
        `  Redaction   : ${redactSecrets ? "on (best-effort)" : "off"}\n` +
        "  Network     : chatgpt.com only. No upload, no telemetry, no third party.\n" +
        "  Sensitivity : the export may contain credentials, health, legal, financial or " +
        "work-confidential material.\n" +
        "Use { indexOnly: true } to export titles and timestamps only.",
    );
  }

  // Destination allowlisting, before anything is fetched or written. This is unconditional:
  // the allowUnsafeDest override was removed in 1.9.1. An escape hatch that lets a plaintext
  // copy of an entire chat history be written into a synced folder or a git repo is not a
  // guardrail, and documenting it did not make it one.
  const objection = isAbsolute(outputDir)
    ? destinationObjection(outputDir)
    : "the destination must be an absolute path (or start with ~/)";
  if (objection) {
    throw new Error(
      `Refusing to export to ${outputDir} — ${objection}. ${destinationAdvice(objection)}`,
    );
  }

  const errors: string[] = [];

  // Create the output directory and verify it. ensurePrivateDir opens it O_NOFOLLOW (so a
  // symlinked leaf is refused BEFORE its mode is touched — chmod would otherwise follow the link),
  // requires a real directory owned by this user, and forces 0700 through the descriptor so a
  // reused permissive directory is tightened too.
  const settledDir = ensurePrivateDir(outputDir, null, true);
  const settledObjection = destinationObjection(settledDir);
  if (settledObjection) {
    throw new Error(
      `Refusing to export to ${outputDir} — after creation it resolves to ${settledDir}, ` +
        `which is unacceptable: ${settledObjection}.`,
    );
  }

  // The list of a manifest this tool left here earlier (see `written` below). Read first, so a
  // file of the user's under a fixed name this run will write is refused before anything is
  // fetched or written. writePrivate refuses it too, but only when it gets there, after every
  // conversation was fetched. Conversation files are named from the list, so only writePrivate
  // can check those.
  const carried = carriedFiles(settledDir);
  if (carried === null) {
    throw new UnsafeDestinationError(
      `Refusing to export to ${settledDir} — it already holds ${MANIFEST_NAME}, and that is not ` +
        "a manifest this tool wrote (or an interrupted export cut it short). Nothing was written. " +
        "Pick an empty folder, or move that file away.",
    );
  }
  for (const name of indexOnly ? ["index.json"] : ["index.json", "summary.md"]) {
    let present = false;
    try {
      lstatSync(join(settledDir, name));
      present = true;
    } catch {
      present = false;
    }
    if (present && !carried.includes(name)) {
      throw new UnsafeDestinationError(
        `Refusing to export to ${settledDir} — it already holds ${name}, and no earlier export ` +
          "by this tool lists it there (an export made before 1.9.4 lists nothing). " +
          "Nothing was written. Pick an empty folder, or move that file away.",
      );
    }
  }

  // Every path below is built from the CANONICAL directory. The conversations subdirectory must
  // be a real directory at exactly <settledDir>/conversations — a symlink there, left behind in a
  // reused export directory, is refused instead of being written through.
  const convDir = indexOnly
    ? null
    : ensurePrivateDir(join(settledDir, "conversations"), join(settledDir, "conversations"), false);

  // Ownership marker + expiry, so `export.sh --purge` / `--purge-expired` will accept this
  // directory later. Without it the delete path refuses to touch these files, by design.
  //
  // `files` lists every file written here, and it is all purge deletes. A name goes on it only
  // once its write has returned: a planned summary.md that never got written would mark a
  // summary.md of the user's as ours. A manifest this tool left in a reused directory hands its
  // list on (read before the first write below truncates it), so an earlier export's files stay
  // purgeable. The manifest is written first, then rewritten after index.json, every
  // MANIFEST_REWRITE_EVERY conversations, after summary.md, and on the way out of a failed run.
  // Only a name on this list may be written over; any other existing file stops the export.
  // The manifest is replaced only once the check above found none there, or one this tool wrote.
  const nowEpoch = Math.floor(Date.now() / 1000);
  const written = new Set<string>(carried);
  const writeManifest = (): void =>
    writePrivate(
      settledDir,
      MANIFEST_NAME,
      JSON.stringify(
        {
          format: MANIFEST_FORMAT,
          tool: "chatgpt-exporter-ultimate",
          created_at_epoch: nowEpoch,
          expires_at_epoch: nowEpoch + expireDays * 86400,
          expire_days: expireDays,
          index_only: indexOnly,
          redacted: redactSecrets,
          files: [...written],
        },
        null,
        2,
      ),
      true,
    );
  const recordWritten = (name: string): void => {
    // A name purge would refuse spoils the whole list, so it is stopped here, at the source.
    if (!RECORDED_NAME.test(name)) {
      throw new Error(
        `Cannot record ${name} in the manifest: export.sh --purge would refuse the whole list.`,
      );
    }
    written.add(name);
  };
  writeManifest();

  try {
    // Fetch conversation list
    console.log("Fetching conversation list...");
    const listResult = await browserEvaluate(FETCH_CONVERSATIONS_JS);
    const { items: listed } = JSON.parse(listResult) as { items: ConversationItem[] };

    // The cap is applied ONCE, here, to the list every later step uses: index.json (index-only
    // too), the fetch loop and summary.md. The consent text promises "the N most recent
    // conversations"; index.json used to be written from the full list before the cap, so with
    // `limit: 1` every title still reached disk. The list is taken in the order chatgpt.com returns
    // it (no `order` parameter is sent), which is what "most recent" relies on.
    const items = limit ? listed.slice(0, limit) : listed;

    console.log(
      items.length < listed.length
        ? `Found ${listed.length} conversations; keeping the first ${items.length} (limit)`
        : `Found ${listed.length} conversations`,
    );

    // Save index (capped like everything else)
    writePrivate(
      settledDir,
      "index.json",
      redact(JSON.stringify(items, null, 2), redactSecrets),
      written.has("index.json"),
    );
    recordWritten("index.json");
    writeManifest();

    if (indexOnly) {
      console.log(
        "indexOnly: skipping message bodies. Only the manifest and index.json were written.",
      );
      // The folder actually written, resolved (1.9.6): export.sh --purge follows no symbolic link
      // inside home, so the path as typed, when it runs through one, would be refused.
      console.log(`Delete it when done:  ./scripts/export.sh --purge -o "${settledDir}"`);
      return { exported: 0, outputDir: settledDir, errors };
    }

    // The markdown files are named after the title, so it is redacted before it becomes a file
    // name.
    const titleSlug = (item: ConversationItem) =>
      slugify(redact(item.title || "untitled", redactSecrets));

    // Fetch each conversation (`items` is already capped)
    let exported = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      onProgress?.(i + 1, items.length, item.title || "Untitled");

      try {
        const convResult = await browserEvaluate(createFetchConversationJS(item.id));
        const conversation = JSON.parse(convResult) as FullConversation;

        // Save JSON
        if (format === "json" || format === "both") {
          const name = `${item.id}.json`;
          writePrivate(
            convDir!,
            name,
            redact(JSON.stringify(conversation, null, 2), redactSecrets),
            written.has(`conversations/${name}`),
          );
          recordWritten(`conversations/${name}`);
        }

        // Save Markdown
        if (format === "md" || format === "both") {
          const md = redact(conversationToMarkdown(conversation), redactSecrets);
          const name = `${item.id}_${titleSlug(item)}.md`;
          writePrivate(convDir!, name, md, written.has(`conversations/${name}`));
          recordWritten(`conversations/${name}`);
        }

        exported++;

        // Rate limiting delay
        if (i < items.length - 1) {
          await new Promise((r) => setTimeout(r, DELAY_MS));
        }
      } catch (err) {
        // A destination-integrity failure aborts the whole run; it is not a per-conversation
        // hiccup.
        if (err instanceof UnsafeDestinationError) throw err;
        const errMsg = `Failed to export ${item.id} (${item.title}): ${err}`;
        console.error(errMsg);
        errors.push(errMsg);
      }

      if ((i + 1) % MANIFEST_REWRITE_EVERY === 0) writeManifest();
    }

    // Create summary.
    //
    // Conversation TITLES are conversation content: people paste keys, client names and medical
    // detail into the first message, and ChatGPT titles the thread from it. Redaction used to be
    // applied to index.json and to the per-conversation files but NOT here, so a run with
    // { redact: true } produced a "redacted" export whose summary still listed every title in
    // clear. The whole rendered summary now goes through the same filter as everything else.
    const summary = redact(
      `# ChatGPT Export Summary

**Date:** ${new Date().toISOString()}
**Total Conversations:** ${items.length}
**Exported:** ${exported}
**Errors:** ${errors.length}

## Conversations

${items.map((i) => `- [${i.title || "Untitled"}](conversations/${i.id}_${titleSlug(i)}.md)`).join("\n")}
`,
      redactSecrets,
    );

    writePrivate(settledDir, "summary.md", summary, written.has("summary.md"));
    recordWritten("summary.md");
    writeManifest();

    return { exported, outputDir: settledDir, errors };
  } catch (err) {
    // Best effort: keep the list of what reached disk before the failure, so purge can still clean
    // it up. The caller needs the original error, so a failure here is not reported.
    try {
      writeManifest();
    } catch {
      // the export is already failing; its own error is the one to surface
    }
    throw err;
  }
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  console.log("This script should be run from the OpenClaw agent context.");
  console.log("The agent will use the browser tool to execute the export.");
  console.log("\nInvoke it by name, so ordinary conversation about ChatGPT cannot trigger it:");
  console.log('  "chatgpt-exporter-ultimate: export my conversations"');
  console.log("");
  console.log("It writes plaintext copies of your conversations to");
  console.log("~/.local/share/chatgpt-export/<date> (mode 0700), index-only unless you ask for");
  console.log("full content, and will not run until you have confirmed the destination and scope.");
  console.log("Delete an export:  ./scripts/export.sh --purge -o <dir>");
  console.log("Off switch: CHATGPT_EXPORT_DISABLE=1 or touch ~/.openclaw/chatgpt-export.disabled");
}
