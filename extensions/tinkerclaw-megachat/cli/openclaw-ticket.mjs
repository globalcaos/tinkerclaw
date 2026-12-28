#!/usr/bin/env node
/**
 * FORK 2026-12-05: openclaw-ticket -- an area's root chat lists, opens, briefs and reads its tickets.
 *
 * With the area switch on, the root chat of an area (the area book's `roots`) does not do the work itself: it
 * routes each task to a chat of its area, its TICKETS, and reads the result before it answers the owner. This
 * is its only road to them. The caller is $TC_SESSION_KEY; a caller that is no area's root gets exit 2 from
 * every command.
 *
 * Usage:
 *   openclaw-ticket.mjs sweep [--all]        the last answer of each ticket that moved since the caller's previous sweep,
 *                                            one line for each other ticket active in the last 7 days, open or asleep;
 *                                            --all prints every answer again
 *                                            last: the cards whose sentence is missing or stale, with
 *                                            proofs, waits and repeats to write it from (`card say`)
 *   openclaw-ticket.mjs list [--json]        the tickets of the caller's area (chain slaves left out, and refused by send);
 *                                            each line names the pin (Auto when none is stored)
 *   openclaw-ticket.mjs open "<title>" [--model <id>]
 *                                            a new chat, filed as a ticket; its key is the last line
 *   openclaw-ticket.mjs delegate "<title>" <file> --ask "<one line>" [--card <id> | --card-new "<title>" [--icon "<emoji>"]]
 *                            [--no-wake] [--thinking <level>] [--model <id> [--paid]]
 *                                            open + send in ONE call: the hand-over for a new subject (same flags
 *                                            as send); `send` is for a ticket already on it
 *   openclaw-ticket.mjs send <key> <file> [--ask "<one line>"] [--no-wake] [--thinking <level>] [--model <id> [--paid]]
 *                                            arm the wake (the ticket's turn end wakes the caller), then send;
 *                                            the last line names the area's other tickets busy right now;
 *                                            --model pins the ticket's model first (auto gives the choice back);
 *                                            --ask: his ask in his own words, the wake's `⟦TASK⟧` line (else the
 *                                            first quoted passage of the message, askLineOf), and a `going` step
 *                                            on the Tasks panel: --card <id> names the card, --card-new "<title>"
 *                                            makes one, else the ticket's open card or a new one; --step <id>
 *                                            --again counts a repeat of that step; a brief of 200 characters or
 *                                            more that went to another ticket of this root in the last 24 h is
 *                                            refused (exit 1): one brief, one ticket (delegate too)
 *   openclaw-ticket.mjs read <key> [n]       the ticket's last n assistant answers (default 1), after one
 *                                            `on the board:` line for each card step of it still to move
 *   openclaw-ticket.mjs need add --title "<short title>" --why "<two or three sentences>" \
 *       --option "<line>" --option "<line>" [--option …] [--ticket <key>] [--before "<YYYY-MM-DD HH:MM>"] \
 *       (an option is "[*]<label, 40 characters at most>[ => <the full answer>]"; a longer label is refused)
 *       [--again "<why it is back>"]
 *   openclaw-ticket.mjs need add <file.json> {title, why, ticket?, before?, again?, options: ["<line>", …]}
 *                                            a decision for the owner, shown on the panel of the area's mega-chat;
 *                                            a tap sends the option's text into the ticket as his prompt; one he
 *                                            dismissed is refused unless --again says why it is back
 *   openclaw-ticket.mjs need list [--all] [--json]
 *                                            the panel's open items (--all: and those answered, dropped or
 *                                            dismissed in 14 days)
 *   openclaw-ticket.mjs need drop <id> [--why "<text>"]
 *                                            take an item off the panel
 *   openclaw-ticket.mjs wake [--task "<one line>"]
 *                                            from a TICKET only: arm the butler's wake on this ticket toward its
 *                                            area's root, so the root hears when this turn ends. It sends no
 *                                            message. Exit 0 armed, 2 not a ticket of an area with a root,
 *                                            3 the wake could not be armed, 4 the ticket has no turn running
 *   openclaw-ticket.mjs report list [--all] [--json]
 *                                            the reports in the caller's own chat, open first (--all: every one);
 *                                            --json: {chat, reports:[{key, at, from, label, task, title, state,
 *                                            mark?, receipt}], folded}, `from` the ticket key on the wake or null;
 *                                            `receipt` "unseen" | "glimpsed" | "read": his own acts only
 *   openclaw-ticket.mjs report collapse <key> [<key> …] --why obsolete|answered|overtaken [--note "<text>"]
 *                                            fold reports to one line on the page, with the reason
 *   openclaw-ticket.mjs report open <key> [<key> …]
 *                                            unfold them, whoever folded them
 *
 *   openclaw-ticket.mjs card add --title "<60 max>" [--link "<kind>|<label>|<href or path>"] [--icon "<emoji>"]
 *                                            a card on the area's Tasks panel (root only); its id is the last line
 *   openclaw-ticket.mjs card icon <card> "<emoji>"
 *                                            the subject's icon in the mega-chat ("" takes it away; root only)
 *   openclaw-ticket.mjs card step <card> add --label "<60 max>" --ask "<his words>" [--ticket <key>]
 *                                            a step on the card; its id is the last line. The same active ask
 *                                            filed by the other side of a handoff returns its existing id.
 *   openclaw-ticket.mjs card step <card> <step> --going | --claimed [--proof "<check>"] | --done --proof "<what was checked>" |
 *       --parked --waits-for "<what>" [--until "<YYYY-MM-DD HH:MM>"] | --needs <pending id> | --again ["<his new words>"]
 *                                            move a step (--done and --again: root only)
 *   openclaw-ticket.mjs card say <card> "<one sentence, 140 max>" [--link "<kind>|<label>|<href or path>"]
 *                                            the card's sentence (root only)
 *   openclaw-ticket.mjs card link <card> "<kind>|<label>|<href or path>"
 *                                            the card's one link
 *   openclaw-ticket.mjs card list [--all] [--json]
 *                                            the area's open cards, one line each (--all: done and dismissed too;
 *                                            --json: the feed cards)
 *   openclaw-ticket.mjs card show <card>       one card, then one line per step (id | state | label | ticket)
 *   openclaw-ticket.mjs card stuck [<area>] [--send]   every stuck step of the area; --send: the blue sweep into its root
 *   openclaw-ticket.mjs card drop <card> --why "<text>"
 *                                            a card made by mistake leaves the board (root only; never finished work)
 *   openclaw-ticket.mjs card reopen <card> --why "<text>"
 *                                            file a card he dismissed again, with the reason (root only)
 *
 *   openclaw-ticket.mjs stop <key>          stop the ticket's turn, every child run it started and its long jobs (no wake)
 *   openclaw-ticket.mjs model <key> <id|auto>
 *                                            pin the ticket's model (auto, or the default model, stores no pin: Auto)
 *   openclaw-ticket.mjs model --idle <id|auto>
 *                                            the same pin on every idle ticket of the area; a busy ticket is left
 *   openclaw-ticket.mjs effort <key> <level|auto>
 *                                            store the ticket's effort for every turn (auto clears it)
 *   openclaw-ticket.mjs close <key>         close its tab on the page (the chat is kept, asleep)
 *   openclaw-ticket.mjs delete <key> --yes  stop it, close its tab and delete it (the transcript is archived)
 *   openclaw-ticket.mjs usage [--json]       each ticket's tokens today and this Claude week, its share of every
 *                                            Claude chat's tokens and its estimated share of the seat's week
 *   openclaw-ticket.mjs rearm [--dry-run]   start again every armed wake whose unit is gone (a reboot, a crash) and
 *                                            whose timeout has not ended; one line per record. Any caller, no
 *                                            TC_SESSION_KEY: the mega-chat plugin runs it at gateway start
 *
 * Exit codes: 0 done · 1 bad usage · 2 not a root, or the key is not a ticket of this area · 3 the wake
 * could not be armed (nothing sent) · 4 the gateway refused or did not answer, or `wake` outside a turn.
 *
 * FORK 2026-12-06 (pending decisions): `need` is also open to a ticket of an area that has a root (the
 * reading of isTicketOf): a ticket files, lists and drops its own items; a root files for one of its tickets
 * (--ticket) and sees its whole area. An option line has the `choices` grammar: a leading `*` marks the
 * recommended one, `label => text` sends text, with no `=>` the label is sent. An option that is a command
 * (`/…`, `allow <code>`) is refused: the tap sends it as the owner's own words. The store is
 * lib/pending-decisions.mjs; `need` never calls the gateway.
 *
 * FORK 2026-12-06 (report acts, round 2): a REPORT is an exchange in the root chat that an agent or the system
 * opened (a ticket's wake). He dismisses one on the page, and the butler folds one that is obsolete, answered or
 * overtaken with `report collapse`; both are marks in the pending store (`_read.json`), keyed by the page's own
 * report key (reportsOf). The sweep lists what he dismissed since the last sweep. A ticket's wake carries the
 * task in his words on a second line, `⟦TASK⟧ …`, which the page shows on the report's blue row.
 * FORK 2026-12-06 (report open, contract C7): every wake also names its ticket, `⟦FROM⟧ <key>` before the task
 * line, so the page's Full answer button puts the ticket's chat on screen. `report list --json` gives it as `from`.
 * FORK 2026-12-06 (need dismiss, contract C8): he closes a panel card he will not answer with Dismiss. Seen, not
 * answered: `need add` refuses the same ticket and title again and says what to do instead, unless `--again` says
 * why it is back. The sweep lists the cards he dismissed, and the guard cards he hid, since the previous sweep.
 * FORK 2026-12-08 (list pin, model --idle): `list` names each ticket's stored pin (Auto when none). `model --idle`
 * pins every idle ticket of the area in one call. 2026-12-08: a pin of idle tickets walked sessions.json because
 * `list` did not show the model, then looped `model <key>` twenty-one times.
 *
 * FORK 2026-12-11 (tasks panel): `card` writes the area's Tasks panel (lib/task-cards.mjs). The root may do
 * everything in its area; a ticket adds and moves steps (going, claimed, parked, needs) and sets the link only on
 * cards that hold one of its own steps: only the butler makes, says, drops or reopens a card and marks a step
 * done (with proof). `send --ask` always files the ask on a card as a `going` step and prints `card <id> step
 * <id>`; an ask that repeats a step counts it again, one that repeats a step of a card he dismissed reopens that
 * card. The board never fails a send: a failed write prints `board: not written (<why>)`. The sweep prints the
 * board first: the cards he dismissed and discussed since the previous sweep, then every dropped step.
 *
 * Root and ticket follow one definition, shared with the page (tinker-ui/src/areas.ts, applyTicketRequest)
 * and the gateway's tab contract. The tool reads the desk file and never writes it: a new ticket is a
 * request `{id, op:"ticket", masterKey, slaveKey, title?, at}` appended to chain-requests.json beside the
 * desk file, which an open page applies and clears. Every message it sends wears the `⟦AGENT:<label>⟧`
 * marker, so it can never pass for the owner's words: it cannot answer a guard question or release one.
 *
 * Environment:
 *   TC_SESSION_KEY           the calling chat (must be an area's root)
 *   TINKER_UI_STATE          the desk file (default ~/.openclaw/data/tinker-ui-state.json)
 *   OPENCLAW_STATE_DIR       state dir (default ~/.openclaw); keeps ticket-tool/opened.json and ticket-wakes/
 *   OPENCLAW_GATEWAY_URL     default http://127.0.0.1:18789 (WS derived)
 *   OPENCLAW_GATEWAY_TOKEN   or gateway.auth.token in ~/.openclaw/openclaw.json
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveConfigRef } from "../lib/config-ref.mjs";
import { sweepNow } from "../lib/megachat-reminder.mjs";
import {
  addItem,
  dropItem,
  endedAt,
  FROM_KEY_RE,
  FROM_MARK,
  findItem,
  hiddenGuards,
  MARK_WHYS,
  oneLine,
  parseOptionLine,
  pendingDirFor,
  readArea,
  readMarkInfo,
  readReceipts,
  reportsOf,
  setRead,
  sortOpen,
  sweepMarksOf,
  takeSweepMark,
  TASK_MARK,
} from "../lib/pending-decisions.mjs";
import { stuckCount, stuckGroups, stuckLines } from "../lib/stuck-guard.mjs";
import {
  addCard,
  addStep,
  boardFeed,
  busyParents,
  dismissedSimilar,
  dropCard,
  findCard,
  linkNeed,
  minionHubOf,
  minionJobChats,
  openCardForTicket,
  openNeedSet,
  parseLink,
  quietMs,
  readBoard,
  readStep,
  reopenCard,
  runningJobChats,
  sayCard,
  setIcon,
  setLink,
  setStep,
  similarStep,
  stepDropped,
  taskCardsDirFor,
} from "../lib/task-cards.mjs";
import { planCoordination } from "../lib/ticket-coordination.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WAKE_REL = "skills/conversation-loop/scripts/wake-on-finish.mjs";

/** The TinkerClaw checkout this plugin runs from (2026-12-11, the tool moved into the mega-chat plugin). The wake
 *  is the conversation-loop skill's script, shared with other callers, so it stays in the repo: from the source
 *  plugin (extensions/tinkerclaw-megachat/cli) the root is three levels up, from a build (dist/extensions/…) four;
 *  an installed copy finds it through OPENCLAW_TINKERCLAW_ROOT or the bundled plugins dir. "" when none holds it. */
export function tinkerclawRoot(env = process.env) {
  const bundle = env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  const candidates = [
    env.OPENCLAW_TINKERCLAW_ROOT ?? "",
    path.resolve(HERE, "..", "..", ".."),
    path.resolve(HERE, "..", "..", "..", ".."),
    bundle ? path.resolve(bundle, "..", "..") : "",
    bundle ? path.resolve(bundle, "..") : "",
  ].filter(Boolean);
  return candidates.find((root) => fs.existsSync(path.join(root, WAKE_REL))) ?? "";
}

const ROOT = tinkerclawRoot();
export const WAKE_SCRIPT = ROOT ? path.join(ROOT, WAKE_REL) : "";
const MAIN = "main";
const RECENT_OPEN_MS = 60_000;
// FORK 2026-12-19: one brief, one ticket. The IE3 vendor-block worker was sent the PLC work order another ticket
// had received two minutes before (the root re-used the file it had read for the exploration gate) and started on
// the plant PLC until a safeguard stopped its session. A brief this long that already went to another ticket of the
// same root inside this window is refused before any call; short lines ("stop", "continue") stay free.
const BRIEF_ONCE_MS = 24 * 60 * 60_000;
const BRIEF_ONCE_MIN_CHARS = 200;
// FORK 2026-12-23: a chat creation that timed out keeps its key for the next try. On 22 Dec the gateway answered 15
// of 42 creations after this tool's 60 s limit (the slowest after 336 s), all of them with the chat made. Every retry
// asked under a new key: nine hand-overs filed nothing and left empty chats behind. A second creation under the same
// key is the same chat to the gateway, so a retry can never make two.
const LATE_OPEN_MS = 60 * 60_000;
const RETRY_MS = 2_000;
const TRIES = 3;
const USAGE =
  'usage: openclaw-ticket.mjs rearm [--dry-run] | sweep [--all] | plan <file.json> | list [--json] | wake [--task "<one line>"] | open "<title>" [--model <id>] | delegate "<title>" <file> --ask "<one line>" [--card <id> | --card-new "<title>" [--icon "<emoji>"]] [--no-wake] [--thinking <level>] [--model <id> [--paid]] | send <key> <file> [--ask "<one line>"] [--card <id> | --card-new "<title>" [--icon "<emoji>"]] [--step <id> --again] [--no-wake] [--thinking <level>] [--model <id> [--paid]] | read <key> [n] | need add --title "<title>" --why "<why>" --option "[*]<label, 40 characters at most>[ => <the full answer>]" --option "<label>[ => …]" [--ticket <key>] [--before "<YYYY-MM-DD HH:MM>"] [--again "<why it is back>"] | need add <file.json> | need list [--all] [--json] | need drop <id> [--why "<text>"] | report list [--all] [--json] | report collapse <key> [<key> …] --why obsolete|answered|overtaken [--note "<text>"] | report open <key> [<key> …] | card add --title "<title>" [--link "<kind>|<label>|<href>"] | card step <card> add --label "<label>" --ask "<his words>" [--ticket <key>] | card step <card> <step> --going|--claimed [--proof "<check>"]|--done --proof "<check>"|--parked --waits-for "<what>" [--until "<YYYY-MM-DD HH:MM>"]|--needs <pending id>|--again ["<his new words>"] | card say <card> "<one sentence>" [--link "<kind>|<label>|<href>"] | card link <card> "<kind>|<label>|<href>" | card list [--all] [--json] | card show <card> | card drop <card> --why "<text>" | card reopen <card> --why "<text>" | card stuck [<area>] [--send] | stop <key> | model <key> <id|auto> [--paid] | model --idle <id|auto> [--paid] | effort <key> <level|auto> | close <key> | delete <key> --yes | usage [--json]';

// ─── the definition (pure) ───

/** trim; "" or an `agent:` key stays; else `agent:main:` is implied. */
export function canon(k) {
  const t = typeof k === "string" ? k.trim() : "";
  return !t || t.startsWith("agent:") ? t : `agent:main:${t}`;
}

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const own = (o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined);

/** The area book in the desk file; null unless it parses to an object with on === true and an areas array. */
export function readBook(desk) {
  try {
    const book = JSON.parse(own(own(desk, "choices"), "areas:book"));
    return isObj(book) && book.on === true && Array.isArray(book.areas) ? book : null;
  } catch {
    return null;
  }
}

/** Area id → root key, in the book's area order; a key an earlier area took is skipped. */
export function rootsOf(book) {
  const out = new Map();
  const taken = new Set();
  for (const a of book?.areas ?? []) {
    const id = isObj(a) ? a.id : undefined;
    if (typeof id !== "string" || id === MAIN) {
      continue;
    }
    const v = own(book.roots, id);
    const key = typeof v === "string" ? canon(v) : "";
    if (key && !taken.has(key)) {
      taken.add(key);
      out.set(id, key);
    }
  }
  return out;
}

const hasArea = (book, id) =>
  typeof id === "string" && book.areas.some((a) => isObj(a) && a.id === id);

export function rootAreaOf(book, key) {
  const k = canon(key);
  for (const [id, root] of rootsOf(book)) {
    if (root === k) {
      return id;
    }
  }
  return null;
}

export function openTabOf(desk, key) {
  const k = canon(key);
  const tabs = Array.isArray(desk?.tabs) ? desk.tabs : [];
  return tabs.find(
    (t) => isObj(t) && typeof t.sessionKey === "string" && canon(t.sessionKey) === k,
  );
}

function areaOfSession(book, key) {
  const v = own(book.chats, canon(key));
  return hasArea(book, v) ? v : MAIN;
}

function areaOfTab(book, tab) {
  const v = own(book.tabs, tab.id);
  return hasArea(book, v) ? v : areaOfSession(book, tab.sessionKey);
}

export function areaOfChat(desk, book, key) {
  const tab = openTabOf(desk, key);
  return tab ? areaOfTab(book, tab) : areaOfSession(book, key);
}

/** The pending `ticket` requests of root R for chat K. */
export function pendingFor(requests, rootKey, key) {
  const r = canon(rootKey);
  const k = canon(key);
  return (Array.isArray(requests) ? requests : []).filter(
    (q) =>
      isObj(q) &&
      q.op === "ticket" &&
      typeof q.masterKey === "string" &&
      canon(q.masterKey) === r &&
      typeof q.slaveKey === "string" &&
      canon(q.slaveKey) === k,
  );
}

/** ctx = { desk, book, requests }. */
export function isTicketOf(ctx, key, rootKey) {
  const { desk, book, requests } = ctx;
  if (!book) {
    return false;
  }
  const area = rootAreaOf(book, rootKey);
  if (area === null || canon(key) === canon(rootKey) || rootAreaOf(book, key) !== null) {
    return false;
  }
  if (areaOfChat(desk, book, key) === area) {
    return true;
  }
  return (
    pendingFor(requests, rootKey, key).length > 0 &&
    !openTabOf(desk, key) &&
    own(book.chats, canon(key)) === undefined
  );
}

/**
 * A ticket named by its tab id alone (`mxbo35yg`, the form the page and the notes use). `canon` reads a bare
 * id as `agent:main:<id>`, which is never a ticket. So when the key as given is not a ticket of the root's
 * area and holds no colon, the id is read as the root's sibling (`agent:main:tinker:<id>`) and used if that
 * one is a ticket. Anything else comes back as given, and the caller's own check refuses it.
 */
export function ticketKeyOf(ctx, key, rootKey) {
  const t = typeof key === "string" ? key.trim() : "";
  if (!t || t.includes(":") || isTicketOf(ctx, t, rootKey)) {
    return key;
  }
  const sibling = canon(rootKey).replace(/[^:]*$/, t);
  return isTicketOf(ctx, sibling, rootKey) ? sibling : key;
}

/**
 * Why `send` and `read` refuse this key. A chat of another area is named with its key and its area, and the line asks
 * for that key in the brief of the ticket that takes the subject over.
 * FORK 2026-12-20: an ask came back whose ticket sat in another area. The root tried to read that ticket first, as its
 * contract says, and was told only to open a new one. The new brief did not name the old ticket, so a measurement
 * against the repair reached neither the new worker nor the owner, who was told the repair was verified.
 */
function notMyTicketLine(ctx, key, rootKey, area) {
  const { desk, book } = ctx;
  const t = typeof key === "string" ? key.trim() : "";
  const k = canon(t.includes(":") ? t : canon(rootKey).replace(/[^:]*$/, t));
  const elsewhere =
    book &&
    rootAreaOf(book, k) === null &&
    (openTabOf(desk, k) || own(book.chats, k) !== undefined);
  if (!elsewhere) {
    return `${canon(key)} is not a ticket of the area ${area.name}: open a ticket with \`open\`, or move that chat into this area on the page`;
  }
  const id = areaOfChat(desk, book, k);
  const a = book.areas.find((x) => isObj(x) && x.id === id);
  const name = (typeof a?.name === "string" && a.name.trim()) || id;
  return `${k} is not a ticket of the area ${area.name}, it belongs to the area ${name}: to go on with its subject, open a ticket with \`open\` and name ${k} in the brief, so the new worker reads first what that one found; or move that chat into this area on the page`;
}

/** The slave ends of the desk's master-slave chains (a tab's live key wins, as in tab-chain-contract.ts). */
export function chainSlaves(desk) {
  const keyOfTab = new Map();
  for (const t of Array.isArray(desk?.tabs) ? desk.tabs : []) {
    if (typeof t?.id === "string") {
      keyOfTab.set(t.id, typeof t.sessionKey === "string" ? canon(t.sessionKey) : undefined);
    }
  }
  let raw;
  try {
    raw = JSON.parse(String(own(own(desk, "choices"), "loop:chains") ?? "[]"));
  } catch {
    return new Set();
  }
  const out = new Set();
  for (const c of Array.isArray(raw) ? raw : []) {
    if (typeof c?.master !== "string" || typeof c?.slave !== "string") {
      continue;
    }
    const k =
      keyOfTab.get(c.slave) ?? (typeof c.slaveKey === "string" ? canon(c.slaveKey) : undefined);
    if (k) {
      out.add(k);
    }
  }
  return out;
}

/** The tickets of root R from the files alone: key, its open tab or none, pending, title. */
export function ticketsOf(ctx, rootKey) {
  const { desk, book, requests } = ctx;
  if (!book || rootAreaOf(book, rootKey) === null) {
    return [];
  }
  const seen = new Set();
  const candidates = [
    ...(Array.isArray(desk?.tabs) ? desk.tabs : []).map((t) => t?.sessionKey),
    ...Object.keys(isObj(book.chats) ? book.chats : {}),
    ...(Array.isArray(requests) ? requests : []).map((q) => q?.slaveKey),
  ];
  const slaves = chainSlaves(desk);
  const out = [];
  for (const raw of candidates) {
    const key = typeof raw === "string" ? canon(raw) : "";
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (slaves.has(key) || !isTicketOf(ctx, key, rootKey)) {
      continue;
    }
    const tab = openTabOf(desk, key);
    const pend = pendingFor(requests, rootKey, key);
    const reqTitle = pend.map((q) => q.title).findLast((t) => typeof t === "string" && t.trim());
    out.push({
      key,
      open: !!tab,
      pending: pend.length > 0,
      title: (typeof tab?.title === "string" && tab.title.trim()) || reqTitle?.trim() || null,
    });
  }
  return out;
}

// ─── files ───

export function pathsFrom(env = process.env) {
  const desk =
    env.TINKER_UI_STATE || path.join(os.homedir(), ".openclaw", "data", "tinker-ui-state.json");
  const stateDir = env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  return {
    desk,
    requests: path.join(path.dirname(desk), "chain-requests.json"),
    opened: path.join(stateDir, "ticket-tool", "opened.json"),
    late: path.join(stateDir, "ticket-tool", "late.json"),
    sent: path.join(stateDir, "ticket-tool", "sent.json"),
    sessions: path.join(stateDir, "agents", "main", "sessions", "sessions.json"),
    wakes: wakeRecordDirOf(env),
  };
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** A missing or corrupt desk file has no book, so no root. */
export function loadContext(paths) {
  const desk = readJson(paths.desk);
  const requests = readJson(paths.requests)?.requests;
  return { desk, book: readBook(desk), requests: Array.isArray(requests) ? requests : [] };
}

/** Append one request, written as slave-chat.py's file_chain_request writes it (temp file, then rename). */
export function fileTicketRequest(paths, { rootKey, key, title, now }) {
  const reqs = readJson(paths.requests)?.requests;
  const r = {
    id: crypto.randomBytes(6).toString("hex"),
    op: "ticket",
    masterKey: canon(rootKey),
    slaveKey: canon(key),
    ...(title ? { title } : {}),
    at: new Date(now).toISOString(),
  };
  const tmp = `${paths.requests}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify({ requests: [...(Array.isArray(reqs) ? reqs : []), r] }, null, 2),
  );
  fs.renameSync(tmp, paths.requests);
  return r;
}

function recentOpens(paths, now) {
  const list = readJson(paths.opened)?.opened;
  return (Array.isArray(list) ? list : []).filter(
    (o) => isObj(o) && typeof o.at === "number" && now - o.at < RECENT_OPEN_MS,
  );
}

function rememberOpen(paths, { rootKey, key, now }) {
  const list = [...recentOpens(paths, now), { root: canon(rootKey), key: canon(key), at: now }];
  fs.mkdirSync(path.dirname(paths.opened), { recursive: true });
  const tmp = `${paths.opened}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ opened: list }));
  fs.renameSync(tmp, paths.opened);
}

/** The creations that timed out in the last hour: {root, title, key, at}. */
function lateOpens(paths, now) {
  const list = readJson(paths.late)?.late;
  return (Array.isArray(list) ? list : []).filter(
    (o) =>
      isObj(o) &&
      typeof o.key === "string" &&
      typeof o.at === "number" &&
      now - o.at < LATE_OPEN_MS,
  );
}

function saveLateOpens(paths, late) {
  fs.mkdirSync(path.dirname(paths.late), { recursive: true });
  const tmp = `${paths.late}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ late }));
  fs.renameSync(tmp, paths.late);
}

const briefHash = (message) =>
  crypto.createHash("sha256").update(String(message).trim()).digest("hex").slice(0, 16);

function recentSends(paths, now) {
  const list = readJson(paths.sent)?.sent;
  return (Array.isArray(list) ? list : []).filter(
    (s) => isObj(s) && typeof s.at === "number" && now - s.at < BRIEF_ONCE_MS,
  );
}

/** The last send of this same brief to another ticket of this root (any ticket when `key` is null), or null. */
function briefSentElsewhere(paths, { rootKey, key, message, now }) {
  if (String(message).trim().length < BRIEF_ONCE_MIN_CHARS) {
    return null;
  }
  const hash = briefHash(message);
  const hits = recentSends(paths, now).filter(
    (s) => s.root === canon(rootKey) && s.hash === hash && (key === null || s.key !== canon(key)),
  );
  return hits.at(-1) ?? null;
}

function rememberSend(paths, { rootKey, key, message, now }) {
  if (String(message).trim().length < BRIEF_ONCE_MIN_CHARS) {
    return;
  }
  const row = { root: canon(rootKey), key: canon(key), hash: briefHash(message), at: now };
  fs.mkdirSync(path.dirname(paths.sent), { recursive: true });
  const tmp = `${paths.sent}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ sent: [...recentSends(paths, now), row] }));
  fs.renameSync(tmp, paths.sent);
}

function briefElsewhereLine(ctx, me, prior, outcome) {
  const title = ticketsOf(ctx, me)
    .find((t) => t.key === prior.key)
    ?.title?.trim();
  return `this brief already went to ${prior.key}${title ? ` (${title})` : ""} at ${hhmm(prior.at)}: a brief is written for one ticket, and ${outcome}. Write this ticket its own brief in the same call: what he asked of it, and what is new. A ticket that died gets its ask again in a new brief that says what its last answer was (\`read ${prior.key} 1\`).`;
}

// FORK 2026-12-18 (ticket titles follow the task): a ticket's name is the subject of the last task handed to it,
// written by the butler (the `open`/`delegate` title, then the title of the card each send carries). Machine notices
// (wakes, longjob ends, rebuild reports) never come through here, so they never rename. Only `cookiePhrase` is
// written: the `label` keeps its key suffix because sessions.patch refuses a label another chat holds.
const LEAD_ICON = /^[^\p{L}\p{N}\s]+/u;

/**
 * The name a ticket gets: the icon (given, else the one it wears) and the words; "" when there are no words. The
 * key's last four letters at the end of the words go: older cards copied the ticket's label, suffix and all.
 */
export function ticketName(words, icon, current, key = "") {
  const tail = String(key).split(":").pop().slice(-4);
  let raw = String(words ?? "")
    .replace(LEAD_ICON, "")
    .trim();
  if (tail && raw.endsWith(` ${tail}`)) {
    raw = raw.slice(0, -(tail.length + 1));
  }
  const w = oneLine(raw, LABEL_MAX, { wordEnd: true });
  if (!w) {
    return "";
  }
  const i = (icon ?? "").trim() || LEAD_ICON.exec(String(current ?? "").trim())?.[0] || "";
  return i ? `${i} ${w}` : w;
}

/**
 * FORK 2026-12-18: the name a ticket shows, as the page shows it: its open tab's title, else the display name the
 * gateway keeps (`cookiePhrase`, set from the task), else the title of its pending request, else its label without
 * the four key letters. `list` used to put the label first, so it printed "Chat choice buttons 0zks" while the page
 * showed the task's name.
 */
export function shownName(t, row) {
  const tab = t?.open && typeof t.title === "string" ? t.title.trim() : "";
  const cookie = typeof row?.cookiePhrase === "string" ? row.cookiePhrase.trim() : "";
  const req = typeof t?.title === "string" ? t.title.trim() : "";
  const label =
    typeof row?.label === "string" ? ticketName(row.label, "", row.label, t?.key ?? "") : "";
  return tab || cookie || req || label || null;
}

/** Names the ticket after its task; prints one `name:` line either way, and never fails the command. */
async function nameTicket(paths, key, words, icon, source, deps) {
  const k = canon(key);
  const current = readJson(paths.sessions)?.[k]?.cookiePhrase;
  const name = ticketName(words, icon, current, k);
  if (!name) {
    deps.out(`name: kept (${source}: no card title to name it after)`);
    return;
  }
  if (typeof current === "string" && current.trim() === name) {
    deps.out(`name: kept "${name}" (${source}: same task subject)`);
    return;
  }
  try {
    await deps.gw.call("sessions.patch", { key: k, cookiePhrase: name, cookiePhraseUserSet: true });
    deps.out(`name: "${name}" (${source})`);
  } catch (e) {
    deps.out(`name: not changed (${source}: ${e.message})`);
  }
}

// ─── gateway (as openclaw-spawn-subagent.mjs reaches it) ───

export class GatewayError extends Error {
  /** kind: "refused" (the gateway answered no) | "no-answer" (no gateway, no handshake, no reply). */
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

function resolveToken(env) {
  if (env.OPENCLAW_GATEWAY_TOKEN) {
    return env.OPENCLAW_GATEWAY_TOKEN;
  }
  const cfg = readJson(path.join(os.homedir(), ".openclaw", "openclaw.json"));
  const t = resolveConfigRef(cfg?.gateway?.auth?.token ?? cfg?.gateway?.controlUi?.auth?.token);
  return typeof t === "string" && t ? t : "";
}

// How long a busy gateway may take to greet. 2026-12-23: its stalls outlast the old 10 s. In three days 104 calls of
// chats came back with "no gateway handshake", and the chats wrote their own retry loops. A gateway that is down
// refuses at once, so the longer wait costs nothing there. It stays under the 60 s the chats give a small call.
const HANDSHAKE_MS = 45_000;

async function openGateway(env, readOnly) {
  const token = resolveToken(env);
  if (!token) {
    throw new GatewayError(
      "no-answer",
      "no gateway token: set OPENCLAW_GATEWAY_TOKEN or gateway.auth.token",
    );
  }
  const { WebSocket } = await import("ws");
  const url = (env.OPENCLAW_GATEWAY_URL ?? "http://127.0.0.1:18789")
    .replace(/^http/, "ws")
    .replace(/\/$/, "");
  const ws = new WebSocket(url, {
    headers: { Origin: "http://127.0.0.1:18790", Authorization: `Bearer ${token}` },
  });
  const pending = new Map();
  let down = null;
  const send = (method, params, ms) =>
    new Promise((resolve, reject) => {
      if (down) {
        return reject(new GatewayError("no-answer", down));
      }
      const id = `tkt-${crypto.randomUUID()}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new GatewayError("no-answer", `no answer to ${method} after ${ms / 1000} s`));
      }, ms);
      const settle = (fn) => (v) => {
        clearTimeout(timer);
        fn(v);
      };
      pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      ws.send(JSON.stringify({ type: "req", id, method, params }));
    });
  await new Promise((resolve, reject) => {
    const fail = (why) => {
      clearTimeout(timer);
      down = why;
      for (const p of pending.values()) {
        p.reject(new GatewayError("no-answer", why));
      }
      pending.clear();
      reject(new GatewayError("no-answer", why));
    };
    const timer = setTimeout(
      () => fail(`no gateway handshake at ${url} after ${HANDSHAKE_MS / 1000} s`),
      HANDSHAKE_MS,
    );
    ws.on("message", (buf) => {
      let f;
      try {
        f = JSON.parse(new TextDecoder().decode(buf));
      } catch {
        return;
      }
      if (f.type === "event" && f.event === "connect.challenge") {
        send(
          "connect",
          {
            minProtocol: 3,
            maxProtocol: 3,
            client: {
              id: "webchat-ui",
              displayName: "openclaw-ticket",
              version: "0.1",
              platform: "cli",
              mode: "webchat",
            },
            role: "operator",
            scopes: [readOnly ? "operator.read" : "operator.admin"],
            caps: [],
            auth: { token },
          },
          HANDSHAKE_MS,
        ).then(
          () => {
            clearTimeout(timer);
            resolve();
          },
          (e) => {
            clearTimeout(timer);
            fail(`the gateway refused the connection: ${e.message}`);
          },
        );
        return;
      }
      const p = f.type === "res" ? pending.get(f.id) : undefined;
      if (p) {
        pending.delete(f.id);
        if (f.ok === false || f.error) {
          p.reject(new GatewayError("refused", f.error?.message ?? JSON.stringify(f.error ?? f)));
        } else {
          p.resolve(f.payload ?? f.result ?? {});
        }
      }
    });
    ws.on("error", (e) => fail(`gateway socket error: ${e?.message ?? e}`));
    ws.on("close", () => fail("the gateway closed the connection"));
  });
  return {
    call: (method, params, ms = 30_000) => send(method, params, ms),
    close: () => {
      try {
        ws.close();
      } catch {}
    },
  };
}

/** One connection, opened at the first call. */
export function lazyGateway(env = process.env, { readOnly = false } = {}) {
  let conn = null;
  return {
    call: async (method, params, ms) => {
      conn ??= openGateway(env, readOnly).catch((e) => {
        throw e instanceof GatewayError
          ? e
          : new GatewayError("no-answer", String(e?.message ?? e));
      });
      return (await conn).call(method, params, ms);
    },
    close: async () => {
      if (conn) {
        try {
          (await conn).close();
        } catch {}
      }
    },
  };
}

// ─── the wake (as slave-chat.py arm starts it) ───

// FORK 2026-12-11 (bug-log `ticket-wake-dies-with-its-process`): the wake's duty was only a transient systemd unit,
// so a reboot or a crash lost it and nothing armed it again. It is written down first: one record per unit, the
// exact systemd-run argv, deleted by the watcher when its wake is delivered or its timeout ends (wake-on-finish.mjs
// exit codes), or by disarmWake. `rearm` starts every record whose unit is gone. The watcher adds `queuedTold` to it, the
// waiting prompt it told the root of, so the one that replaces it does not tell it twice.

/** `<state dir>/ticket-wakes`, beside the tool's other files. */
export function wakeRecordDirOf(env = process.env) {
  const stateDir = env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "ticket-wakes");
}

export function wakeRecordPathOf(unit, env = process.env) {
  return path.join(wakeRecordDirOf(env), `${unit}.json`);
}

function writeWakeRecord(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
  fs.renameSync(tmp, file);
}

/** -> [{ file, record } | { file, bad }] in name order. */
export function readWakeRecords(env = process.env) {
  const dir = wakeRecordDirOf(env);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names.toSorted().map((n) => {
    const file = path.join(dir, n);
    const r = readJson(file);
    const ok =
      isObj(r) &&
      typeof r.unit === "string" &&
      Array.isArray(r.argv) &&
      r.argv.every((a) => typeof a === "string") &&
      typeof r.armedAt === "number" &&
      typeof r.timeoutEnd === "number";
    return ok ? { file, record: r } : { file, bad: true };
  });
}

const LIVE_UNIT = new Set(["active", "activating", "reloading", "deactivating"]);

export function wakeUnitOf(ticketKey) {
  const unit = `ticket-wake-${canon(ticketKey)
    .split(":")
    .at(-1)
    .replace(/[^A-Za-z0-9]/g, "-")}`;
  return {
    unit,
    ready: path.join(os.tmpdir(), `${unit}.ready`),
    log: path.join(os.tmpdir(), `${unit}.log`),
  };
}

/** The wake's line when no task line is known (wake-on-finish.mjs's own default). */
export const WAKE_LINE = "turn finished, continue";
export { FROM_MARK, TASK_MARK };

/**
 * The words of a ticket's wake (contract C7): the wake line; `⟦FROM⟧ <the ticket's canonical key>` when that key
 * matches FROM_KEY_RE; `⟦TASK⟧ <task>` when there is a task. -> { message, fromOk }
 */
export function wakeMessageOf(ticketKey, task) {
  const from = canon(ticketKey);
  const fromOk = FROM_KEY_RE.test(from);
  const lines = [WAKE_LINE];
  if (fromOk) {
    lines.push(`${FROM_MARK} ${from}`);
  }
  if (task) {
    lines.push(`${TASK_MARK} ${task}`);
  }
  return { message: lines.join("\n"), fromOk };
}

/**
 * Start wake-on-finish.mjs as its own systemd user unit (it outlives this turn): when the ticket's turn ends,
 * the root gets "turn finished, continue", a second line `⟦FROM⟧ <ticket key>`, and with a `task` a third line
 * `⟦TASK⟧ <task>` (wakeMessageOf). -> { ok, unit, log, why? } once its ready file appears (60 s).
 */
export async function armWake(
  { ticketKey, rootKey, label, task, env = process.env },
  {
    run = spawnSync,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    hours = 6,
    warn = (line) => process.stderr.write(`${line}\n`),
    now = () => Date.now(),
  } = {},
) {
  const { unit, ready, log } = wakeUnitOf(ticketKey);
  const wake = wakeMessageOf(ticketKey, task);
  if (!wake.fromOk) {
    warn(
      `the wake of ${JSON.stringify(canon(ticketKey))} goes without its ${FROM_MARK} line: not a key the page can open`,
    );
  }
  if (!WAKE_SCRIPT) {
    throw new Error(
      `no TinkerClaw checkout holds ${WAKE_REL}: set OPENCLAW_TINKERCLAW_ROOT, or send with --no-wake`,
    );
  }
  run("systemctl", ["--user", "stop", unit], { encoding: "utf8" });
  fs.rmSync(ready, { force: true });
  const armedAt = now();
  const timeoutS = Math.round(hours * 3600);
  const record = wakeRecordPathOf(unit, env);
  // The wake resolves `ws` from this package.json: the checkout's own, where its node_modules are.
  const setenv = [`--setenv=OPENCLAW_WS_REQUIRE_BASE=${path.join(ROOT, "package.json")}`];
  if (env.OPENCLAW_GATEWAY_URL) {
    setenv.push(`--setenv=OPENCLAW_GATEWAY_URL=${env.OPENCLAW_GATEWAY_URL}`);
  }
  const argv = [
    "--user",
    `--unit=${unit}`,
    "--collect",
    "-p",
    `StandardOutput=append:${log}`,
    "-p",
    `StandardError=append:${log}`,
    ...setenv,
    process.execPath,
    WAKE_SCRIPT,
    "--watch",
    canon(ticketKey),
    "--wake",
    canon(rootKey),
    "--ready-file",
    ready,
    "--brief",
    // 2026-12-05: the bubble in the mega-chat carries the ticket's name; without it the watcher read the session
    // label of a chat the page had not named yet and titled the bubble "New chat".
    ...(label ? ["--label", label] : []),
    // FORK 2026-12-06 (report acts, round 2): the task in his words rides on the wake, a second line. The
    // service manager expands `$` in a unit's arguments, so each one is doubled (checked: systemd 257 keeps
    // the line break and turns `$$` into `$`).
    // FORK 2026-12-06 (report open, C7): always a message now, since every wake names its ticket.
    "--message",
    wake.message.replace(/\$/g, () => "$$"),
    "--timeout",
    String(timeoutS),
    // The arm time and the record ride in the argv, so `rearm` starts the identical command (wake-on-finish.mjs).
    "--armed-at",
    String(armedAt),
    "--record",
    record,
  ];
  // On disk before the unit starts: a watcher that dies at any later point leaves its duty behind.
  writeWakeRecord(record, {
    v: 1,
    unit,
    argv,
    ticketKey: canon(ticketKey),
    rootKey: canon(rootKey),
    armedAt,
    timeoutEnd: armedAt + timeoutS * 1000,
  });
  const r = run("systemd-run", argv, { encoding: "utf8" });
  if (r?.error || r?.status !== 0) {
    fs.rmSync(record, { force: true });
    const why = (r?.error?.message ?? r?.stderr ?? r?.stdout ?? "").trim().split("\n").at(-1);
    return { ok: false, unit, log, why: `systemd-run failed: ${why || `exit ${r?.status}`}` };
  }
  for (let i = 0; i < 240; i++) {
    try {
      if (fs.statSync(ready).size > 0) {
        return { ok: true, unit, log };
      }
    } catch {}
    await sleep(250);
  }
  return { ok: false, unit, log, why: "the watcher did not reach the gateway within 60 s" };
}

export function disarmWake(unit, { run = spawnSync, env = process.env } = {}) {
  run("systemctl", ["--user", "stop", unit], { encoding: "utf8" });
  fs.rmSync(wakeRecordPathOf(unit, env), { force: true });
}

/**
 * Start again every recorded wake whose unit is not live and whose timeout has not ended; remove an expired one,
 * set aside one that does not parse. Safe to run twice: a unit started by the first run is live for the second.
 * -> lines, one per record.
 */
export function rearmWakes({
  env = process.env,
  run = spawnSync,
  now = Date.now(),
  dryRun = false,
} = {}) {
  const lines = [];
  for (const entry of readWakeRecords(env)) {
    const name = path.basename(entry.file);
    if (entry.bad) {
      if (!dryRun) {
        fs.renameSync(entry.file, `${entry.file}.bad`);
      }
      lines.push(`${name}: unreadable, ${dryRun ? "would be set aside" : "set aside as .bad"}`);
      continue;
    }
    const { unit, argv, ticketKey, timeoutEnd } = entry.record;
    const out = run("systemctl", ["--user", "is-active", unit], { encoding: "utf8" })?.stdout;
    const state = typeof out === "string" ? out.trim() : "";
    if (LIVE_UNIT.has(state)) {
      lines.push(`${unit}: still live (${ticketKey})`);
      continue;
    }
    if (timeoutEnd <= now) {
      if (!dryRun) {
        fs.rmSync(entry.file, { force: true });
      }
      lines.push(`${unit}: expired, ${dryRun ? "would be removed" : "removed"} (${ticketKey})`);
      continue;
    }
    if (dryRun) {
      lines.push(`${unit}: would be re-armed (${ticketKey})`);
      continue;
    }
    // A unit left failed (not collected) keeps its name taken.
    run("systemctl", ["--user", "reset-failed", unit], { encoding: "utf8" });
    const r = run("systemd-run", argv, { encoding: "utf8" });
    if (r?.error || r?.status !== 0) {
      const why = (r?.error?.message ?? r?.stderr ?? r?.stdout ?? "").trim().split("\n").at(-1);
      lines.push(`${unit}: re-arm failed, record kept (${why || `exit ${r?.status}`})`);
      continue;
    }
    lines.push(`${unit}: re-armed (${ticketKey})`);
  }
  return lines;
}

// ─── commands ───

const AGENT_MARK = /^\s*⟦AGENT:[^⟧]*⟧/;
const markOf = (label) => `⟦AGENT:${label.replace(/[⟦⟧\n]/g, "").slice(0, 60) || "Root"}⟧`;

// FORK 2026-12-06 (report acts, round 2): the task line a ticket's wake carries, the ask as he put it.
const TASK_MAX = 140;
/** A task line: one line, no `⟦` or `⟧`, at most 140 characters cut at a word end; "" when it reads as a command. */
export const taskLineOf = (text) =>
  oneLine(String(text ?? "").replace(/[⟦⟧]/g, " "), TASK_MAX, { wordEnd: true });
const QUOTED_RE = /"([^"]*)"|“([^”]*)”/g;

/**
 * The task line a brief carries when the butler passed no --ask: the first passage in double quotes (straight or
 * curly) of 12 characters or more, its first sentence (to the first `.`, `?` or `!` before a space or the end, or
 * to the first line break), cleaned by taskLineOf. "" when the brief quotes no such passage.
 */
export function askLineOf(messageText) {
  for (const m of String(messageText ?? "").matchAll(QUOTED_RE)) {
    const passage = (m[1] ?? m[2]).trim();
    if (passage.length < 12) {
      continue;
    }
    const line = passage.split("\n")[0];
    return taskLineOf(/^.*?[.?!](?=\s|$)/.exec(line)?.[0] ?? line);
  }
  return "";
}

function textOf(m) {
  const c = m?.content;
  if (typeof c === "string") {
    return c;
  }
  return Array.isArray(c)
    ? c
        .map((b) =>
          typeof b === "string" ? b : b?.type === "text" || b?.type == null ? (b?.text ?? "") : "",
        )
        .join("")
    : (m?.text ?? "");
}

const minute = (ms) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";
function ago(ms, now) {
  const m = Math.round((now - ms) / 60_000);
  return m < 60
    ? `${m} min ago`
    : m < 2880
      ? `${Math.round(m / 60)} h ago`
      : `${Math.round(m / 1440)} d ago`;
}

/** Live fields from two read-only calls (sessions.list, sessions.preview), or null when the gateway is away. */
async function liveFields(gw, keys) {
  let rows;
  try {
    rows = (await gw.call("sessions.list", {}))?.sessions;
  } catch (e) {
    return { why: e.message };
  }
  const byKey = new Map((Array.isArray(rows) ? rows : []).map((r) => [canon(r?.key), r]));
  const prompts = new Map();
  if (keys.length) {
    try {
      const res = await gw.call("sessions.preview", {
        keys: keys.slice(0, 64),
        limit: 20,
        maxChars: 200,
      });
      for (const p of res?.previews ?? []) {
        const last = (p?.items ?? []).findLast(
          (i) => i?.role === "user" && !/^\s*⟦/.test(i.text ?? ""),
        );
        if (last?.text?.trim()) {
          prompts.set(canon(p.key), last.text.trim().replace(/\s+/g, " ").slice(0, 120));
        }
      }
    } catch {} // the prompt is optional; busy and activity still stand
  }
  return { byKey, prompts, listed: Array.isArray(rows) };
}

/** In a turn right now: true or false from its sessions.list row, null with no row. */
const isBusy = (row) => (row ? (row.run ? row.run.live === true : row.status === "running") : null);

/**
 * FORK 2026-12-24 (bug-log `silent-tail-settled-answered`): chat -> how many tools its last turn ran before it ended on
 * the silent token alone. chat.history does not show that token, so such a turn looks like one that answered with its
 * narration; the gateway's prompt ledger knows. Empty when it cannot say (an older gateway, or one that is starting).
 */
async function silentEnds(gw) {
  try {
    const ends = (await gw.call("promptLedger.status", {}))?.silentEnds;
    return new Map((Array.isArray(ends) ? ends : []).map((e) => [canon(e?.sessionKey), e?.tools]));
  } catch {
    return new Map();
  }
}

/** The mark of such an idle ticket on its line in `sweep` and `list`; "" when its last turn spoke. */
const silentMarkOf = (tools) =>
  typeof tools === "number" ? ` | ⚠ ended silent after ${tools} tool${tools === 1 ? "" : "s"}` : "";

/**
 * FORK 2026-12-06: the last line of `send`. The butler's reply names what runs beside the new task (contract
 * rule 4), so the tool prints it from one read-only sessions.list and the butler does not guess.
 */
async function busyBesideLine(ctx, me, key, deps) {
  const live = await liveFields(deps.gw, []);
  if (live.why) {
    return `busy beside it: unknown (${live.why})`;
  }
  const names = ticketsOf(ctx, me)
    .filter((t) => t.key !== canon(key) && isBusy(live.byKey.get(t.key)) === true)
    .map((t) => t.title ?? ((live.byKey.get(t.key)?.label || "").trim() || t.key));
  return `busy beside it: ${names.length ? names.join(" · ") : "none"}`;
}

/**
 * FORK 2026-12-08 (butler flow study, private notes): 15 lanes of one
 * area died at start on a Claude usage limit, and failed lanes were restarted within minutes 19 times (12 failed
 * again). `send` prints whether a Claude seat has room, so the brief can say "wait for the reset" before the
 * ticket starts lanes. The real CLI passes `seatRoom`; without it (tests) no line is printed.
 */
function seatRoomLine(deps) {
  if (typeof deps.seatRoom !== "function") {
    return null;
  }
  const r = deps.seatRoom();
  if (!r) {
    return null;
  }
  if (r.room) {
    return "Claude seat: room for new Claude lanes";
  }
  const why = r.full.length ? ` (${r.full.join("; ")})` : "";
  // 2026-12-16: weeks full with extra usage on still starts worker lanes (role leads bill it, journal
  // `[thalamus-auto] billing=claude-extra-usage`); three sends that evening printed "dies at start" and every lane ran.
  if (r.extra?.length) {
    return `Claude seat: weeks full${why}. Extra usage is on for ${r.extra.join(", ")}: worker lanes run on Astra (ChatGPT) first and bill that extra usage only when ChatGPT has no room either (journal \`[thalamus-auto] billing=\`). Never restart a lane that stopped on a usage limit`;
  }
  return `Claude seat: NO ROOM${why}. A Claude lane started now dies at start. Name no model: Auto runs the work on Astra (ChatGPT), code too, and it waits when neither has room. Never retry`;
}

/** The seat keeper's `room` answer, or null when the keeper is not installed or did not answer in 5 s. */
export function readSeatRoom(script) {
  if (!script || !fs.existsSync(script)) {
    return null;
  }
  const r = spawnSync("python3", ["-I", script, "room"], { encoding: "utf8", timeout: 5000 });
  if (r.error || (r.status !== 0 && r.status !== 1)) {
    return null;
  }
  const lines = (r.stdout ?? "").split("\n");
  const full = lines.filter((l) => l.startsWith("FULL ")).map((l) => l.slice(5).trim());
  const extra = lines.filter((l) => l.startsWith("EXTRA ")).map((l) => l.slice(6).trim());
  return { room: r.status === 0, full, extra };
}

/**
 * FORK 2026-12-08 (butler flow study): 8 times a ticket ended its turn with work still open, no job of its own
 * running, and nobody wrote to it for more than an hour (median 187 min, 69 h in all); the butler noticed after
 * 71 to 447 min, twice never. The sweep marks such a ticket so the butler pushes it or says why it waits.
 */
const OPEN_WORK_RE =
  /\b(not (?:yet|done|merged|installed|live|finished|run)|still (?:running|open|owed|to do|missing)|next (?:round|step)|I will|will (?:run|start|send|report|install|finish)|waiting (?:for|on)|owed|blocked|remaining|left to do|pending)\b/i;
const NOTHING_OPEN_RE = /\bnothing (?:further |else |more )?(?:is )?(?:owed|open|pending|left)\b/i;
const WAITS_ON_OWNER_RE =
  /\bpanel\b|waiting for (?:you|him|his|the owner)|your (?:ok|call|answer|choice|word)/i;
export const STALL_QUIET_MS = 3_600_000;

/** The first line of an answer's last part that names open work, or "" when none does. */
export function openWorkOf(text) {
  // A choices or points block is his decision or his topics, not work the ticket still owes.
  const tail = sweepTextOf(text)
    .replace(/^[ \t]*```(?:choices|points)[^\n]*\n[\s\S]*?\n[ \t]*```[ \t]*$/gm, "")
    .slice(-2000);
  if (NOTHING_OPEN_RE.test(tail)) {
    return "";
  }
  // Work that waits for the owner is on his panel, not stalled.
  const lines = tail.split("\n");
  const i = lines.findIndex(
    (l) => OPEN_WORK_RE.test(l) && !NOTHING_OPEN_RE.test(l) && !WAITS_ON_OWNER_RE.test(l),
  );
  if (i < 0) {
    return "";
  }
  const flat = (l) =>
    l
      .replace(/<[^>]*>/g, " ")
      .replace(/[*#]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  // A bare heading ("**Still open:**") says nothing alone: take the line under it.
  const head = flat(lines[i]);
  const under =
    /:?$/.test(head) && head.split(" ").length <= 4 ? lines.slice(i + 1).find((l) => l.trim()) : "";
  return (under ? `${head} ${flat(under)}` : head).slice(0, 140);
}

// FORK 2026-12-11 (tasks panel): runningJobChats moved to lib/task-cards.mjs, shared with the board.
export { runningJobChats };

/**
 * FORK 2026-12-18: a ticket whose chat was deleted. The gateway answered, it holds no session for the key, and no
 * tab is open or pending for it: nothing can be sent there and the page shows no row for it, so `list` and `plan`
 * leave it out instead of printing a nameless row. Only an answer from the gateway can tell; without one nothing
 * is hidden.
 */
function chatDeleted(t, live) {
  return live.listed === true && !live.byKey.has(t.key) && !t.open && !t.pending;
}

async function cmdList(ctx, me, area, flags, deps) {
  const all = ticketsOf(ctx, me);
  const live = await liveFields(
    deps.gw,
    all.map((t) => t.key),
  );
  const silent = live.why ? new Map() : await silentEnds(deps.gw);
  const deleted = all.filter((t) => chatDeleted(t, live)).map((t) => t.key);
  const tickets = all.filter((t) => !chatDeleted(t, live));
  const rows = tickets.map((t) => {
    const row = live.byKey?.get(t.key);
    const lastAt = row ? (row.run?.lastActiveAt ?? row.updatedAt ?? null) : null;
    const pin = typeof row?.modelOverride === "string" ? row.modelOverride.trim() : "";
    const lastModel = typeof row?.model === "string" ? row.model.trim() : "";
    const busy = isBusy(row);
    return {
      key: t.key,
      title: shownName(t, row),
      tab: t.open ? "open" : t.pending ? "pending" : "asleep",
      busy,
      // FORK 2026-12-24 (silent tail): how many tools its last turn ran before it ended silent, else null.
      silentAfterTools: busy ? null : (silent.get(t.key) ?? null),
      model: lastModel || null,
      modelOverride: pin || null,
      lastActivityAt: typeof lastAt === "number" ? lastAt : null,
      lastPrompt: live.prompts?.get(t.key) ?? null,
    };
  });
  rows.sort(
    (a, b) =>
      (a.tab === "open" ? 0 : 1) - (b.tab === "open" ? 0 : 1) ||
      (b.lastActivityAt ?? -1) - (a.lastActivityAt ?? -1) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  if (flags.json) {
    deps.out(
      JSON.stringify(
        {
          area,
          root: canon(me),
          gateway: live.why ? "unknown" : "ok",
          tickets: rows,
          deletedChats: deleted,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  deps.out(`tickets of the area ${area.name} (root ${canon(me)}): ${rows.length}`);
  for (const r of rows) {
    const busy = r.busy === null ? "busy ?" : r.busy ? "busy" : "idle";
    const model = r.modelOverride || "Auto";
    const last =
      r.lastActivityAt === null
        ? "last ?"
        : `last ${minute(r.lastActivityAt)} (${ago(r.lastActivityAt, deps.now())})`;
    const prompt = r.lastPrompt ? ` | prompt: ${r.lastPrompt}` : "";
    const silentMark = silentMarkOf(r.silentAfterTools);
    deps.out(
      `${r.key} | ${r.title ?? "(untitled)"} | ${r.tab} | ${busy} | ${model} | ${last}${silentMark}${prompt}`,
    );
  }
  if (!rows.length) {
    deps.out('no ticket yet: open one with `open "<title>"`');
  }
  if (deleted.length) {
    deps.out(`hidden: ${deleted.length} ticket(s) whose chat was deleted (${deleted.join(", ")})`);
  }
  if (live.why) {
    deps.out(`gateway: no answer (${live.why}); busy and last activity unknown`);
  }
  return 0;
}

const SWEEP_DAYS = 7;
const SWEEP_CHARS = 2000;
const SWEEP_NEW_CHARS = 12_000;
const SWEEP_NEW_HEAD = 4000;

/**
 * FORK 2026-12-06 (sweep delta): what the caller needs of a ticket's last answer. Left out: a first line that
 * is the spoken line (a bold name, then italics) and every `html-render` card. The card repeats the text, and
 * with the cut to 600 + 1400 characters it took the place of the answer's own closing lines, where a ticket
 * says what is still open. When nothing else is left, the whole text stands. `read` always gives the whole.
 */
export function sweepTextOf(raw) {
  const whole = String(raw ?? "").trim();
  const kept = whole
    .replace(/^[ \t]*```html-render[^\n]*\n[\s\S]*?\n[ \t]*```[ \t]*$/gm, "")
    .replace(/^\s*\*\*[^*\n]{1,40}:\*\*[ \t]*\*[^\n]*\*[ \t]*(?:\n|$)/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return kept || whole;
}

// A sweep marks an answer read, not delivered. If another prompt cut off that wake after
// a tool call, flag it on the next sweep only. Never replay the job or post a reply here.
export function interruptedSweepWakes(messages, previous) {
  const wakes = [];
  let opener;
  let afterTool = null;
  for (const m of messages) {
    if (m?.role === "user") {
      // Date the interruption by the next prompt. The wake can start on either side of
      // the sweep mark, and the current exchange has no next prompt yet.
      if (opener && afterTool && Number.isFinite(m.timestamp) && m.timestamp > previous) {
        const [wake] = reportsOf([opener, ...afterTool]);
        if (wake?.from && wake.at !== null && !wake.answered) {
          // FORK 2026-12-28 (joined wakes): a joined row holds several tickets' wakes; each one is flagged.
          for (const w of wake.wakes?.length
            ? wake.wakes
            : [{ from: wake.from, task: wake.task }]) {
            wakes.push({ ...wake, from: w.from, task: w.task });
          }
        }
      }
      opener = m;
      afterTool = null;
    } else if (
      m?.role === "toolResult" ||
      m?.stopReason === "toolUse" ||
      (Array.isArray(m?.content) &&
        m.content.some((b) => b?.type === "toolCall" || b?.type === "tool_use"))
    ) {
      afterTool = []; // Progress before the last tool isn't the answer.
    } else {
      afterTool?.push(m);
    }
  }
  return wakes;
}

/**
 * FORK 2026-12-06: contract rule 0 in one call. The last answer of every ticket active in the last 7 days,
 * newest first, a long one cut to its first 600 and last 1400 characters (`read` gives the whole). Before this
 * the butler paid one `list` and one `read` per ticket on every turn. A ticket whose tab is asleep is swept
 * too and marked: the same day a sleeping ticket held three questions for the owner that the sweep of open
 * tabs did not show, and rule 0 exists for the ticket he did not open.
 *
 * FORK 2026-12-06 (sweep delta): a ticket that is idle and has not moved since the caller's previous sweep
 * prints its one line, marked unchanged, and its history is not read: the caller read that answer then.
 * `--all` prints every answer again, for a caller that no longer holds them (after a compaction). Before
 * this every sweep printed every answer again (24 KB for 14 tickets on the day of the change) with the panel
 * last, and a caller that cut the output to keep its context small lost the panel and paid a second call.
 *
 * FORK 2026-12-06 (new answer whole): an answer that moved since the caller's previous sweep is new to the
 * caller. It gets 12,000 characters (first 4,000, last 8,000) and ` | new` on its line: a wake needs the
 * waking ticket's answer whole, to hold it against the ask, and with the middle cut the butler judged a cut
 * answer or paid a `read` after the sweep. An answer printed again keeps the 2,000 cut (`--all`, a busy
 * ticket that has not moved, a caller's first sweep).
 *
 * FORK 2026-12-23 (unread history): a ticket whose history could not be read keeps the mark it had, so the next
 * sweep reads it again and still calls it new. A gateway that is starting lists the sessions and refuses
 * chat.history: the mark moved for every ticket, and the next sweep called answers nobody had printed unchanged.
 *
 * FORK 2026-12-24 (silent tail): an idle ticket whose last turn ran tools and then ended silent has
 * ` | ⚠ ended silent after N tools` on its line until its next turn, unchanged or not, and its text is called what it
 * is: written before the last tool; no text after it.
 */
async function cmdSweep(paths, ctx, me, area, deps, all = false) {
  const live = await liveFields(deps.gw, []);
  if (live.why) {
    deps.err(`no session list from the gateway (${live.why}); nothing was swept`);
    return 4;
  }
  const silent = await silentEnds(deps.gw);
  const now = deps.now();
  const rows = ticketsOf(ctx, me)
    .map((t) => {
      const row = live.byKey.get(t.key);
      const lastAt = row?.run?.lastActiveAt ?? row?.updatedAt ?? null;
      return { key: t.key, title: shownName(t, row), row, lastAt, asleep: !t.open };
    })
    .filter((r) => typeof r.lastAt === "number" && now - r.lastAt < SWEEP_DAYS * 86_400_000)
    .toSorted((a, b) => b.lastAt - a.lastAt);
  // The mark of the previous sweep: the tickets below and the panel section both look back to it. This sweep's own
  // mark is taken at the end, so one that is stopped on the way (a slow gateway) marks nothing.
  const { previous: lastSweep, unswept } = sweepMarksOf(pendingDirFor(paths.desk), canon(me));
  let unchanged = 0;
  const asleep = rows.filter((r) => r.asleep).length;
  // Open work per ticket, kept beside the sweep mark: an unchanged answer is not read again, and a stall is
  // exactly a ticket whose answer stays unchanged. Only the real CLI passes `longjobRoot`.
  const openFile = path.join(pendingDirFor(paths.desk), "sweep-open.json");
  const openSeen = deps.longjobRoot ? (readJson(openFile) ?? {}) : {};
  const jobs = await runningJobs(deps, now);
  // FORK 2026-12-11 (tasks panel): the board first, before the tickets.
  const openWork = rows.some((r) => isBusy(r.row) === true || Boolean(openSeen[r.key]?.open));
  boardSection(paths, area, liveOfRows(live.byKey, jobs, now), lastSweep, now, openWork, deps);
  deps.out(
    `sweep of the area ${area.name}: ${rows.length} tickets active in the last ${SWEEP_DAYS} days (${asleep} asleep)`,
  );
  if (lastSweep !== null && rows.length) {
    try {
      const history = await deps.gw.call("chat.history", {
        sessionKey: canon(me),
        limit: REPORT_ROWS,
        // a joined wake row holds one head, `⟦FROM⟧` and `⟦TASK⟧` per ticket: 1024 cut the later ones (2026-12-28)
        maxChars: 4096,
      });
      for (const wake of interruptedSweepWakes(history?.messages ?? [], lastSweep)) {
        if (rows.some((r) => r.key === wake.from)) {
          deps.out(
            `⚠ interrupted ticket wake at ${minute(wake.at)}: no answer here after tools. Check \`read ${wake.from} 5\` against the request and later replies. Report only what is still owed, including requested pictures. Do not retry the job.`,
          );
        }
      }
    } catch (e) {
      deps.err(`could not check the previous wake: ${e.message}`);
    }
  }
  for (const r of rows) {
    const running = isBusy(r.row);
    const busy = running ? "busy" : "idle";
    const title = r.title ?? "(untitled)";
    const previous = Object.hasOwn(unswept, r.key) ? unswept[r.key] : lastSweep;
    const same = !all && previous !== null && !running && r.lastAt <= previous;
    const fresh = typeof previous === "number" && r.lastAt > previous;
    const marks = `${r.asleep ? " | asleep" : ""}${same ? " | unchanged" : ""}${fresh ? " | new" : ""}`;
    const seen = openSeen[r.key];
    const open = seen && seen.at === r.lastAt ? seen.open : "";
    const stalled =
      deps.longjobRoot &&
      open &&
      (quietMs({ busy: running, lastAt: r.lastAt, job: jobs.has(r.key), now }) ?? 0) >
        STALL_QUIET_MS
        ? ` | ⚠ open work, quiet ${ago(r.lastAt, now).replace(/ ago$/, "")}, no job running: "${open}"`
        : "";
    const silentMark = running ? "" : silentMarkOf(silent.get(r.key));
    deps.out(
      `--- ${r.key} | ${title} | ${busy} | last ${ago(r.lastAt, now)}${marks}${silentMark}${stalled}`,
    );
    if (same) {
      unchanged += 1;
      continue;
    }
    let text;
    try {
      const res = await deps.gw.call("chat.history", {
        sessionKey: r.key,
        limit: 40,
        maxChars: 30_000,
      });
      const last = (res?.messages ?? []).findLast(
        (m) => m?.role === "assistant" && textOf(m).trim(),
      );
      text = sweepTextOf(textOf(last));
      delete unswept[r.key];
      if (deps.longjobRoot) {
        openSeen[r.key] = { at: r.lastAt, open: openWorkOf(textOf(last)) };
      }
    } catch (e) {
      deps.out(`(no history: ${e.message})`);
      unswept[r.key] = previous;
      continue;
    }
    const room = fresh ? SWEEP_NEW_CHARS : SWEEP_CHARS;
    if (text.length > room) {
      const head = fresh ? SWEEP_NEW_HEAD : 600;
      const cut = text.length - room;
      text = `${text.slice(0, head)}\n[… ${cut} characters cut; \`read ${r.key}\` gives all …]\n${text.slice(head - room)}`;
    }
    if (silentMark && text) {
      deps.out(
        "(no text after its last tool: the text below came before it and may be only narration)",
      );
    }
    deps.out(text || "(no answer yet)");
  }
  if (deps.longjobRoot) {
    try {
      fs.mkdirSync(path.dirname(openFile), { recursive: true });
      fs.writeFileSync(openFile, JSON.stringify(openSeen));
    } catch {} // the mark is a hint; the next sweep reads the answers again
  }
  if (unchanged) {
    deps.out(
      `${unchanged} unchanged since your last sweep (${ago(lastSweep, now)}): you read their last answers then; \`sweep --all\` prints every answer again`,
    );
  }
  const since = panelSection(paths, ctx, me, area, now, lastSweep, deps);
  dismissedSection(paths, me, since, deps);
  summarySection(paths, area, now, deps);
  takeSweepMark(pendingDirFor(paths.desk), canon(me), now, unswept);
  return 0;
}

// ─── need: the decisions on the panel of the area's mega-chat ───

const PANEL_FIRST_SWEEP_MS = 86_400_000;
const PANEL_KEEP_MS = 14 * 86_400_000;
const pad2 = (n) => String(n).padStart(2, "0");

/** "YYYY-MM-DD HH:MM" in this process's local time -> ms, or null when it is not such a time. */
export function parseLocalMinute(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(String(s ?? "").trim());
  if (!m) {
    return null;
  }
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const t = new Date(y, mo - 1, d, h, mi);
  const same =
    t.getFullYear() === y &&
    t.getMonth() === mo - 1 &&
    t.getDate() === d &&
    t.getHours() === h &&
    t.getMinutes() === mi;
  return same ? t.getTime() : null;
}

const localMinute = (ms) => {
  const t = new Date(ms);
  return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())} ${pad2(t.getHours())}:${pad2(t.getMinutes())}`;
};

/** Ticket key -> the name the tool shows (its title, else the key). */
function ticketNamer(ctx, rootKey) {
  const titles = new Map(ticketsOf(ctx, rootKey).map((t) => [t.key, t.title]));
  return (key) => titles.get(key) ?? key;
}

// A Discuss reply goes to the mega-chat. The panel stores no option or reply text for it.
function panelAnswer(item, detailed = false) {
  const { discuss, option, text } = item.answer;
  if (discuss) {
    const label = "Discuss in the mega-chat, no option selected";
    return detailed ? `answered via ${label}` : label;
  }
  const label = item.options?.[option]?.label ?? `option ${option + 1}`;
  return detailed ? `answered with option ${option + 1}, ${label}: "${text}"` : label;
}

function itemLine(item, nameOf, now) {
  const before = item.before ? ` | before ${localMinute(Date.parse(item.before))}` : "";
  return `${item.id} | ${nameOf(item.ticket)} | ${item.title} | ${ago(Date.parse(item.at), now)}${before}`;
}

/**
 * FORK 2026-12-06 (pending decisions): the sweep's last section. The butler sees what waits on the panel and
 * what the owner answered there since its previous sweep, so it does not ask him again. -> the time it looked
 * back to (the previous sweep, or 24 h for the first), which the section after it reads too.
 */
function panelSection(paths, ctx, me, area, now, previous, deps) {
  const dir = pendingDirFor(paths.desk);
  const nameOf = ticketNamer(ctx, me);
  const items = readArea(dir, area.id).items;
  const open = sortOpen(items.filter((i) => i.state === "open"));
  if (open.length) {
    deps.out(`Panel: ${open.length} waiting`);
    for (const i of open) {
      deps.out(`- ${itemLine(i, nameOf, now)}`);
    }
  } else {
    deps.out("Panel: nothing waits");
  }
  const since = previous ?? now - PANEL_FIRST_SWEEP_MS;
  answeredLines(items, since, now, deps);
  dismissedCardLines(items, hiddenGuards(dir)[area.id] ?? {}, nameOf, since, now, deps);
  return since;
}

/**
 * FORK 2026-12-06 (need dismiss, C8): the cards he dismissed on the panel since the previous sweep (same mark as
 * the answers), then the guard cards he hid. Seen, not answered: the butler must not file them again by habit,
 * and hiding a guard card released nothing (this tool cannot know whether the step is still held).
 */
function dismissedCardLines(items, hidden, nameOf, since, now, deps) {
  const items2 = items
    .filter((i) => i.state === "dismissed" && endedAt(i) > since)
    .toSorted((a, b) => endedAt(a) - endedAt(b));
  const guards = Object.values(hidden)
    .filter((h) => Date.parse(h.at) > since)
    .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (!items2.length && !guards.length) {
    return;
  }
  deps.out(
    "He dismissed on the panel since your last sweep (seen, not answered: do not file again; go on with your default where the work allows):",
  );
  for (const i of items2) {
    const before = i.before ? ` | before ${localMinute(Date.parse(i.before))}` : "";
    deps.out(`- ${ago(endedAt(i), now)} | ${nameOf(i.ticket)} | ${i.title}${before}`);
  }
  for (const h of guards) {
    deps.out(
      `- ${ago(Date.parse(h.at), now)} | ${nameOf(h.ticket)} | ${h.title || "(a held step)"} | guard card hidden: nothing was released or refused`,
    );
  }
}

/** The panel items he answered after `since`, oldest first, under their heading. */
function answeredLines(items, since, now, deps) {
  const answered = items
    .filter((i) => i.state === "answered" && Date.parse(i.answer?.at ?? "") > since)
    .toSorted((a, b) => Date.parse(a.answer.at) - Date.parse(b.answer.at));
  if (answered.length) {
    deps.out("Answered since your last sweep:");
    for (const i of answered) {
      deps.out(`- ${i.title} → ${panelAnswer(i)} (${ago(Date.parse(i.answer.at), now)})`);
    }
  }
}

/** Who calls `need`: an area's root, or a ticket of an area that has a root. Null for anyone else. */
export function callerOf(ctx, me) {
  if (!me || !ctx.book) {
    return null;
  }
  const rootArea = rootAreaOf(ctx.book, me);
  if (rootArea) {
    return { kind: "root", areaId: rootArea, root: canon(me) };
  }
  for (const [areaId, root] of rootsOf(ctx.book)) {
    if (isTicketOf(ctx, me, root)) {
      return { kind: "ticket", areaId, root };
    }
  }
  return null;
}

const PLAIN_WHY = {
  busy: "the panel file stayed locked for 2 s; try again",
  unreadable: "the panel file cannot be read, so nothing is written over it",
  "bad-area": "the area id is not a slug",
};
const plainWhy = (why) => PLAIN_WHY[why] ?? why;

/** The item's spec from flags or from a JSON file. -> { spec } or { why }. */
function needSpec(args, flags) {
  if (args.length === 0) {
    return {
      spec: {
        title: flags.title ?? "",
        why: flags.why ?? "",
        ticket: flags.ticket,
        before: flags.before,
        again: flags.again,
        options: flags.options,
      },
    };
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(args[0], "utf8"));
  } catch (e) {
    return { why: `cannot read the item file ${args[0]}: ${e.code ?? e.message}` };
  }
  const options = isObj(doc) ? doc.options : undefined;
  if (!Array.isArray(options) || !options.every((o) => typeof o === "string")) {
    return {
      why: `the item file ${args[0]} must hold {title, why, ticket?, before?, again?, options: ["<line>", …]}`,
    };
  }
  const str = (v) => (typeof v === "string" ? v : null);
  return {
    spec: {
      title: str(doc.title) ?? "",
      why: str(doc.why) ?? "",
      ticket: str(doc.ticket),
      before: str(doc.before),
      // a non-string `again` goes through, and the store refuses it as bad-again
      again: doc.again,
      options,
    },
  };
}

function needAdd(dir, ctx, me, caller, area, args, flags, deps, cardsDir = null) {
  const now = deps.now();
  const got = needSpec(args, flags);
  if (got.why) {
    deps.err(got.why);
    return 1;
  }
  const spec = got.spec;
  let ticket;
  if (caller.kind === "root") {
    if (!spec.ticket) {
      deps.err(
        "a root files for one of its tickets: pass --ticket <key>, the ticket whose chat gets his answer",
      );
      return 1;
    }
    ticket = canon(ticketKeyOf(ctx, spec.ticket, me));
    if (!isTicketOf(ctx, ticket, me)) {
      deps.err(
        `${ticket} is not a ticket of the area ${area.name}: open a ticket with \`open\`, or move that chat into this area on the page`,
      );
      return 2;
    }
  } else {
    if (spec.ticket && canon(spec.ticket) !== canon(me)) {
      deps.err(
        `a ticket files only for itself: --ticket must be its own key (${canon(me)}) or left out; nothing was filed`,
      );
      return 2;
    }
    ticket = canon(me);
  }
  let before = null;
  if (spec.before) {
    const t = parseLocalMinute(spec.before);
    if (t === null) {
      deps.err(
        `--before "${spec.before}" is not a local time like 2026-12-09 15:00; nothing was filed`,
      );
      return 1;
    }
    if (t <= now) {
      deps.err(`--before ${spec.before} is in the past; nothing was filed`);
      return 1;
    }
    before = new Date(t).toISOString();
  }
  const lines = spec.options.map(parseOptionLine);
  const rec = lines.findIndex((o) => o.recommended);
  const r = addItem(
    dir,
    {
      area: area.id,
      ticket,
      title: spec.title,
      why: spec.why,
      options: lines.map((o) => ({ label: o.label, text: o.text })),
      recommended: rec < 0 ? null : rec,
      before,
      by: canon(me),
      again: spec.again,
    },
    now,
  );
  if (!r.ok && r.why === "dismissed") {
    dismissedRefusal(dir, area, r, now, deps);
    return 1;
  }
  if (!r.ok) {
    deps.err(
      r.why === "bad-again"
        ? "nothing was filed: --again must be one plain line saying why the question is back, not empty and not a command"
        : `nothing was filed: ${plainWhy(r.why)}`,
    );
    return 1;
  }
  const labels = r.item.options
    .map((o, i) => `${o.label}${i === r.item.recommended ? " (recommended)" : ""}`)
    .join(" · ");
  if (r.reopened) {
    deps.out(
      `filed again on the panel of the area ${area.name}: he sees "${r.item.title}" with ${labels}, and why it is back: "${r.item.again}"`,
    );
    boardLink(cardsDir, area, ticket, r.item.id, now, deps);
    deps.out(r.item.id);
    return 0;
  }
  deps.out(
    `${r.replaced ? "replaced" : "filed"} on the panel of the area ${area.name}: he sees "${r.item.title}" with ${labels}`,
  );
  boardLink(cardsDir, area, ticket, r.item.id, now, deps);
  deps.out(r.item.id);
  return 0;
}

/**
 * FORK 2026-12-14 (Daa live): the decision goes on the Tasks board as the ticket's newest todo or going step
 * (linkNeed), so he sees it on the card with its Daa box; one line says which, before the id line callers read.
 */
function boardLink(cardsDir, area, ticket, needId, now, deps) {
  if (!cardsDir) {
    return;
  }
  let hit = null;
  try {
    hit = linkNeed(cardsDir, area.id, ticket, needId, now);
  } catch {
    hit = null;
  }
  if (hit) {
    deps.out(
      `on the board: card ${hit.card} step ${hit.step} ${hit.already ? "already waits" : "now waits"} for it`,
    );
  }
}

/**
 * FORK 2026-12-06 (need dismiss, C8): what `need add` says when he dismissed the same question. Plain words, so
 * the agent goes on with its default instead of filing it again by habit.
 */
function dismissedRefusal(dir, area, r, now, deps) {
  const at = Date.parse(r.at);
  const old = readArea(dir, area.id).items.find((i) => i.id === r.id);
  const rec =
    old && Number.isInteger(old.recommended) ? old.options?.[old.recommended]?.label : null;
  const goOn = rec
    ? `Go on with the option it recommended (${rec}) or your own default, where the work allows; otherwise wait.`
    : "Go on with your own default where the work allows; otherwise wait.";
  deps.err(
    `nothing was filed: he dismissed this question on the panel ${ago(at, now)} (${localMinute(at)}, item ${r.id}).`,
  );
  deps.err("Dismissed is seen, not answered: he read it and chose not to answer it.");
  deps.err(goOn);
  deps.err(
    'File it again only when it blocks work or has a closing time: the same need add with --again "<why it is back>". He sees that line on the card.',
  );
}

function needList(dir, ctx, me, caller, area, flags, deps) {
  const now = deps.now();
  const all = readArea(dir, area.id).items;
  const mine = caller.kind === "ticket" ? all.filter((i) => i.ticket === canon(me)) : all;
  const open = sortOpen(mine.filter((i) => i.state === "open"));
  const endAt = endedAt;
  const closed = flags.all
    ? mine
        .filter((i) => i.state !== "open" && now - endAt(i) < PANEL_KEEP_MS)
        .toSorted((a, b) => endAt(b) - endAt(a))
    : [];
  if (flags.json) {
    deps.out(
      JSON.stringify(
        {
          area: area.id,
          scope: caller.kind === "ticket" ? canon(me) : "area",
          open,
          ...(flags.all ? { closed } : {}),
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const nameOf = ticketNamer(ctx, caller.root);
  const whose = caller.kind === "ticket" ? " from this ticket" : "";
  deps.out(`panel of the area ${area.name}: ${open.length} waiting${whose}`);
  for (const i of open) {
    // C8: an item filed again shows why it is back
    deps.out(`${itemLine(i, nameOf, now)}${i.again ? ` | again: ${i.again}` : ""}`);
  }
  if (flags.all) {
    deps.out(`answered, dropped or dismissed in the last 14 days: ${closed.length}`);
    for (const i of closed) {
      const head = `${i.id} | ${nameOf(i.ticket)} | ${i.title}`;
      if (i.state === "answered") {
        deps.out(`${head} | ${panelAnswer(i, true)} ${ago(endAt(i), now)}`);
      } else if (i.state === "dismissed") {
        deps.out(`${head} | dismissed ${ago(endAt(i), now)}`);
      } else {
        const why = i.dropped?.why ? `: ${i.dropped.why}` : "";
        deps.out(`${head} | dropped ${ago(endAt(i), now)} by ${i.dropped?.by ?? "?"}${why}`);
      }
    }
  }
  return 0;
}

function needDrop(dir, me, caller, area, id, flags, deps) {
  const item = readArea(dir, area.id).items.find((i) => i.id === id);
  if (!item) {
    if (findItem(dir, id)) {
      deps.err(`${id} is not on the panel of the area ${area.name}: it belongs to another area`);
      return 2;
    }
    deps.err(`no item ${id} on the panel of the area ${area.name}: \`need list\` shows the ids`);
    return 1;
  }
  if (caller.kind === "ticket" && item.ticket !== canon(me)) {
    deps.err(
      `${id} was filed for another ticket of the area ${area.name}: a ticket drops only its own`,
    );
    return 2;
  }
  const r = dropItem(dir, area.id, id, canon(me), flags.why ?? "", deps.now());
  if (!r.ok && r.why === "not-open") {
    // FORK 2026-12-26: already off the panel is what the caller wanted, so it is no failure. His tap often lands
    // first (n-my4a4f30vh73, seconds before the drop), and exit 1 here marked a whole hand-over as failed.
    const now = readArea(dir, area.id).items.find((i) => i.id === id) ?? item;
    const how = now.state === "answered" ? panelAnswer(now, true) : now.state;
    deps.out(
      `${id} was off the panel already: ${how} ${ago(endedAt(now), deps.now())}; nothing changed`,
    );
    return 0;
  }
  if (!r.ok) {
    deps.err(`nothing was dropped: ${plainWhy(r.why)}`);
    return 1;
  }
  deps.out(`dropped ${id}: "${item.title}" left the panel`);
  return 0;
}

function cmdNeed(paths, ctx, me, caller, area, sub, args, flags, deps) {
  const dir = pendingDirFor(paths.desk);
  if (sub === "add") {
    return needAdd(dir, ctx, me, caller, area, args, flags, deps, taskCardsDirFor(paths.desk));
  }
  if (sub === "list") {
    return needList(dir, ctx, me, caller, area, flags, deps);
  }
  return needDrop(dir, me, caller, area, args[0], flags, deps);
}

// ─── card: the area's Tasks panel (lib/task-cards.mjs) ───
// FORK 2026-12-11 (tasks panel): the butler files his asks as cards and steps; tickets move their own steps.

const BOARD_WHY = {
  busy: "the board file stayed locked; try again",
  unreadable: "the board file cannot be read, so nothing is written over it",
  "bad-area": "the area id is not a slug",
  "bad-link":
    'the link must be "<kind>|<label>|<href or path>": kind doc, page, app, picture, draft or answer (url is stored as page); href an http(s) URL, a /path or a ~/path',
  "too-long": "a text is longer than the board takes (title and label 60, sentence 140, proof 300)",
  full: "the board is full of open cards",
  "no-such": "no such card or step",
  "no-proof": 'a step is done only with --proof "<what was checked>"',
  "no-waits-for": 'a parked step needs --waits-for "<what>"',
  "no-need": "a needs step names the panel item: --needs <pending id>",
  "no-why": 'say why: --why "<text>"',
  "bad-icon": "the icon must be one emoji (no letters, digits or spaces)",
  "nothing-to-reopen":
    "it is not dismissed, not dropped and has no open step: nothing to reopen (a finished card gets a new step with `card step <card> add`)",
};
const boardWhy = (why) => BOARD_WHY[why] ?? why;
const LABEL_MAX = 60;
const LINE_MAX = 140;

/** A step's label from his words: one line of 60 characters at most, cut at a word end. */
const labelOf = (ask) =>
  oneLine(ask, LABEL_MAX, { wordEnd: true }) ||
  String(ask ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LABEL_MAX);

/** The ticket as a step names it: its key and its title (the key when it has none). */
function ticketRef(ctx, rootKey, key) {
  const k = canon(key);
  const title = ticketsOf(ctx, rootKey)
    .find((t) => t.key === k)
    ?.title?.trim();
  return { key: k, title: title || k };
}

/**
 * FORK 2026-12-20 (stuck sweep): the chats running a job: a longjob (`longjobRoot`) or a minion job the chat started
 * (`minionJobs`, the hub's `labels.session`). Only the real CLI passes them; tests inject their own.
 */
async function runningJobs(deps, now) {
  const jobs = deps.longjobRoot ? runningJobChats(deps.longjobRoot, now) : new Set();
  if (deps.minionJobs) {
    try {
      for (const k of await deps.minionJobs()) {
        jobs.add(canon(k));
      }
    } catch {} // the hub did not answer: longjobs only, as before
  }
  return jobs;
}

/** Sessions.list rows and running jobs -> the `live` the board reads. */
function liveOfRows(byKey, jobs, now = Date.now()) {
  // FORK 2026-12-14: a ticket whose sub-agents run is working, as on the page (busyParents).
  const parents = busyParents(byKey ? byKey.entries() : [], now);
  return (key) => {
    const row = byKey?.get(canon(key));
    const busy = isBusy(row);
    return {
      busy: parents.has(canon(key)) ? true : busy,
      lastAt: row?.run?.lastActiveAt ?? row?.updatedAt ?? null,
      job: jobs.has(canon(key)),
    };
  };
}

const holdsStepOf = (card, key) => card.steps.some((st) => st.ticket?.key === canon(key));
const isOpenCard = (c) =>
  !c.dropped && !c.dismissedAt && (!c.steps.length || c.steps.some((st) => st.state !== "done"));
const openSteps = (c) => c.steps.filter((st) => st.state !== "done");

/** The card on this area's board, or null after saying why (`code`: the exit code). */
function boardCard(dir, area, id, deps, { withDropped = false } = {}) {
  const hit = findCard(dir, id);
  if (!hit || (hit.card.dropped && !withDropped)) {
    deps.err(`no card ${id} on the board of the area ${area.name}: \`card list\` shows the ids`);
    return { code: 1 };
  }
  if (hit.area !== area.id) {
    deps.err(`${id} is on the board of another area: nothing was written`);
    return { code: 2 };
  }
  return { card: hit.card };
}

const BUTLER_ONLY = {
  add: "only the butler makes a card: add your steps to the card your brief is on (`card list`)",
  say: 'only the butler writes a card\'s sentence; set the link with `card link <card> "<kind>|<label>|<href>"`',
  drop: "only the butler drops a card",
  reopen: "only the butler reopens a card",
  done: "only the butler marks a step done: say `claimed` and what you checked",
  again: "only the butler counts his asking again",
  icon: "only the butler chooses a card's icon",
};

const STEP_MOVES = ["going", "claimed", "done", "parked", "needs", "again"];
const MOVE_TAIL = {
  done: ' --proof "<check>"',
  parked: ' --waits-for "<what>"',
  needs: " <pending id>",
};

/** `card step <card> <move>` with no step id: the flag form, with the card's open step ids when it is on a board. */
function moveWordLine(paths, cardId, move) {
  const hit = findCard(taskCardsDirFor(paths.desk), cardId);
  const open = hit && !hit.card.dropped ? openSteps(hit.card) : [];
  const step = open.length === 1 ? open[0].id : "<step>";
  const steps = open.length
    ? `(open steps: ${open.map((st) => `${st.id} ${st.state}`).join(", ")})`
    : `(\`card show ${cardId}\` lists its steps)`;
  return `usage: the step id comes first, then the move as a flag: card step ${cardId} ${step} --${move}${MOVE_TAIL[move] ?? ""} ${steps}; nothing was written`;
}

/** The step change the flags ask for -> { change } or { why } (said to him as is). */
function stepChange(paths, area, flags) {
  if (flags.going) {
    return { change: { state: "going" } };
  }
  if (flags.claimed) {
    // FORK 2026-12-25: an optional short proof note rides with the claim; a bare --claimed stores none.
    const proof = (flags.proof ?? "").trim();
    return { change: proof ? { state: "claimed", proof } : { state: "claimed" } };
  }
  if (flags.done) {
    const proof = (flags.proof ?? "").trim();
    return proof
      ? { change: { state: "done", proof } }
      : { why: `refused: ${BOARD_WHY["no-proof"]}; nothing was written` };
  }
  if (flags.parked) {
    const waitsFor = (flags.waitsFor ?? "").trim();
    if (!waitsFor) {
      return { why: `refused: ${BOARD_WHY["no-waits-for"]}; nothing was written` };
    }
    let until = null;
    if (flags.until !== null) {
      until = parseLocalMinute(flags.until);
      if (until === null) {
        return {
          why: `--until "${flags.until}" is not a local time like 2026-12-09 15:00; nothing was written`,
        };
      }
    }
    return { change: { state: "parked", waitsFor, until } };
  }
  if (flags.needs !== null) {
    const item = readArea(pendingDirFor(paths.desk), area.id).items.find(
      (i) => i.id === flags.needs,
    );
    return item
      ? { change: { state: "needs-you", need: item.id } }
      : {
          why: `no item ${flags.needs} on the panel of the area ${area.name}: file the decision with \`need add\` first; nothing was written`,
        };
  }
  return { change: { again: true, ...(flags.again ? { ask: flags.again } : {}) } };
}

function cardStep(paths, dir, ctx, me, caller, area, args, flags, deps) {
  const [cardId, which] = args;
  const got = boardCard(dir, area, cardId, deps);
  if (!got.card) {
    return got.code;
  }
  const card = got.card;
  if (caller.kind === "ticket" && !holdsStepOf(card, me)) {
    deps.err(
      `${card.id} holds no step of this ticket: a ticket adds and moves steps only on a card that holds one of its own`,
    );
    return 2;
  }
  const now = deps.now();
  if (which === "add") {
    let ticket = null;
    if (caller.kind === "ticket") {
      if (flags.ticket && canon(flags.ticket) !== canon(me)) {
        deps.err(
          `a ticket adds steps only for itself: --ticket must be its own key (${canon(me)}) or left out; nothing was written`,
        );
        return 2;
      }
      ticket = ticketRef(ctx, caller.root, me);
    } else if (flags.ticket) {
      const key = canon(ticketKeyOf(ctx, flags.ticket, me));
      if (!isTicketOf(ctx, key, me)) {
        deps.err(`${key} is not a ticket of the area ${area.name}: nothing was written`);
        return 2;
      }
      ticket = ticketRef(ctx, me, key);
    }
    const r = addStep(
      dir,
      area.id,
      card.id,
      { label: flags.label, ask: flags.ask, ticket, state: "going", filedBy: caller.kind },
      now,
    );
    if (!r.ok) {
      deps.err(`nothing was written: ${boardWhy(r.why)}`);
      return 1;
    }
    deps.out(
      r.reused
        ? `step "${r.step.label}" already going on "${r.card.title}"; use a distinct --ask for a subtask`
        : `step "${r.step.label}" added to the card "${r.card.title}", going`,
    );
    deps.out(r.step.id);
    return 0;
  }
  const step = card.steps.find((st) => st.id === which);
  if (!step) {
    deps.err(`no step ${which} on the card ${card.id}: \`card list --json\` shows its steps`);
    return 1;
  }
  // A ticket moves only its own steps, never another ticket's step on a shared card (DESIGN §8).
  if (caller.kind === "ticket" && step.ticket?.key !== canon(me)) {
    deps.err(
      `step ${step.id} belongs to another ticket: a ticket moves only its own steps; nothing was written`,
    );
    return 2;
  }
  const move = STEP_MOVES.find((m) =>
    m === "needs" ? flags.needs !== null : m === "again" ? flags.again !== null : flags[m],
  );
  if (caller.kind === "ticket" && (move === "done" || move === "again")) {
    deps.err(BUTLER_ONLY[move]);
    return 2;
  }
  const want = stepChange(paths, area, flags);
  if (want.why) {
    deps.err(want.why);
    return 1;
  }
  const r = setStep(dir, area.id, card.id, step.id, want.change, now);
  if (!r.ok) {
    deps.err(`nothing was written: ${boardWhy(r.why)}`);
    return 1;
  }
  deps.out(
    move === "again"
      ? `repeat of step ${r.step.id} (asked ${r.step.asked}×), ${r.step.state}`
      : `step ${r.step.id} of the card ${r.card.id}: ${r.step.state}`,
  );
  return 0;
}

function cardList(dir, area, flags, live, deps, openNeeds = null) {
  const now = deps.now();
  const feed = boardFeed({
    dir,
    areas: [{ id: area.id, name: area.name }],
    area: area.id,
    now,
    live,
    familiesOf: () => null,
    openNeeds,
  });
  const cards = flags.all
    ? feed.cards
    : feed.cards.filter((c) => c.state !== "done" && !c.dismissedAt);
  if (flags.json) {
    deps.out(JSON.stringify({ area: area.id, cards }, null, 2));
    return 0;
  }
  if (!cards.length) {
    deps.out(`no ${flags.all ? "" : "open "}cards on the board of the area ${area.name}`);
    return 0;
  }
  for (const c of cards) {
    const open = c.steps.filter((st) => st.state !== "done").length;
    deps.out(
      `${c.id} | ${c.dismissedAt ? "dismissed" : c.state} | ${c.icon ? `${c.icon} ` : ""}${c.title} | ${open} open step${open === 1 ? "" : "s"} | ${c.line || "no line"}`,
    );
  }
  return 0;
}

/**
 * FORK 2026-12-24: what a parked step waits for, whole (the board caps it at 200 characters); "" for any other step.
 * `card show` and `read` printed the state alone, so whoever wrote the next brief had to look elsewhere for the case
 * that closes the step.
 */
const waitsForOf = (st) =>
  st.state === "parked"
    ? `waits for: ${st.waitsFor ?? "unknown"}${st.until ? ` until ${localMinute(st.until)}` : ""}`
    : "";

function cardShow(dir, area, id, live, deps, openNeeds = null) {
  const feed = boardFeed({
    dir,
    areas: [{ id: area.id, name: area.name }],
    area: area.id,
    now: deps.now(),
    live,
    familiesOf: () => null,
    openNeeds,
  });
  const c = feed.cards.find((x) => x.id === id);
  if (!c) {
    deps.err(`no card ${id} on the board of the area ${area.name}: \`card list\` shows the ids`);
    return 1;
  }
  const open = c.steps.filter((st) => st.state !== "done").length;
  deps.out(
    `${c.id} | ${c.dismissedAt ? "dismissed" : c.state} | ${c.icon ? `${c.icon} ` : ""}${c.title} | ${open} open step${open === 1 ? "" : "s"} | ${c.line || "no line"}`,
  );
  for (const st of c.steps) {
    const waits = waitsForOf(st);
    deps.out(
      `  ${st.id} | ${st.state} | ${st.label || ""} | ticket: ${st.ticket?.title || st.ticket?.key || "none"}${waits ? ` | ${waits}` : ""}`,
    );
  }
  return 0;
}

/**
 * FORK 2026-12-14 (stuck guard): `card stuck [<area>]` lists every stuck step of an area (claimed to check, dropped,
 * overdue, parked by the backfill), all of them, in the reminder's line shape. `--send` sends the same blue ⏰
 * Reminder sweep into that area's root at once (the owner asked 06:54 for stuck cards in every area to be woken):
 * from a root only, any area; the area's Auto-remind switch is neither read nor changed.
 */
async function cardStuck(paths, dir, ctx, caller, area, target, flags, deps) {
  const id = target ?? area.id;
  if (id !== area.id && caller.kind !== "root") {
    deps.err(`refused: a ticket reads only its own area's board (${area.id})`);
    return 2;
  }
  if (flags.send && caller.kind !== "root") {
    deps.err("refused: only an area's root chat sends a sweep");
    return 2;
  }
  if (!ctx.book.areas.some((x) => isObj(x) && x.id === id)) {
    deps.err(`no area ${JSON.stringify(id)} in the area book`);
    return 2;
  }
  const got = await liveFields(deps.gw, []);
  const jobs = await runningJobs(deps, deps.now());
  const live = liveOfRows(got.byKey, jobs, deps.now());
  if (flags.send) {
    const r = await sweepNow({
      area: id,
      deskFile: paths.desk,
      now: deps.now(),
      liveness: { at: () => live },
      callGateway: ({ method, params, timeoutMs }) => deps.gw.call(method, params, timeoutMs),
      ticketCli: path.join(path.dirname(fileURLToPath(import.meta.url)), "openclaw-ticket.mjs"),
    });
    if (!r.ok) {
      deps.err(`sweep not sent to ${id}: ${r.why}`);
      return 2;
    }
    deps.out(
      r.sent
        ? `sweep sent to ${id} (${r.rootKey}): ${r.stuck} stuck steps`
        : `nothing stuck in ${id}; no sweep sent`,
    );
    return 0;
  }
  const areas = ctx.book.areas.filter((x) => isObj(x) && typeof x.id === "string");
  const feed = boardFeed({
    dir,
    areas,
    area: id,
    now: deps.now(),
    live,
    familiesOf: () => null,
    openNeeds: openNeedSet(pendingDirFor(paths.desk)),
  });
  const g = stuckGroups(feed);
  deps.out(
    `${id}: ${stuckCount(g)} stuck · ${g.check.length} to check · ${g.stopped.length} stopped · ${g.overdue.length} overdue · ${g.backfill.length} backfill`,
  );
  for (const line of stuckLines(g, Number.POSITIVE_INFINITY)) {
    deps.out(line);
  }
  return 0;
}

async function cmdCard(paths, ctx, me, caller, area, args, flags, deps) {
  const dir = taskCardsDirFor(paths.desk);
  const [sub, ...rest] = args;
  if (caller.kind === "ticket" && Object.hasOwn(BUTLER_ONLY, sub)) {
    deps.err(BUTLER_ONLY[sub]);
    return 2;
  }
  if (sub === "list") {
    const got = await liveFields(deps.gw, []);
    const jobs = await runningJobs(deps, deps.now());
    return cardList(
      dir,
      area,
      flags,
      liveOfRows(got.byKey, jobs, deps.now()),
      deps,
      openNeedSet(pendingDirFor(paths.desk)),
    );
  }
  // FORK 2026-12-16: one card and its steps in one call, read from the same feed as `card list`.
  if (sub === "show") {
    const hit = boardCard(dir, area, rest[0], deps);
    if (!hit.card) {
      return hit.code;
    }
    const got = await liveFields(deps.gw, []);
    const jobs = await runningJobs(deps, deps.now());
    return cardShow(
      dir,
      area,
      hit.card.id,
      liveOfRows(got.byKey, jobs, deps.now()),
      deps,
      openNeedSet(pendingDirFor(paths.desk)),
    );
  }
  if (sub === "step") {
    return cardStep(paths, dir, ctx, me, caller, area, rest, flags, deps);
  }
  if (sub === "stuck") {
    return cardStuck(paths, dir, ctx, caller, area, rest[0], flags, deps);
  }
  const now = deps.now();
  let link = null;
  const linkSpec = sub === "link" ? rest[1] : flags.link;
  if (linkSpec !== null && linkSpec !== undefined) {
    link = parseLink(linkSpec);
    if (!link) {
      deps.err(`refused: ${BOARD_WHY["bad-link"]}; nothing was written`);
      return 1;
    }
  }
  if (sub === "add") {
    const r = addCard(
      dir,
      area.id,
      {
        title: flags.title,
        link,
        by: canon(me),
        ...(flags.icon !== null ? { icon: flags.icon } : {}),
      },
      now,
    );
    if (!r.ok) {
      deps.err(`nothing was written: ${boardWhy(r.why)}`);
      return 1;
    }
    deps.out(`card "${r.card.title}" is on the board of the area ${area.name}`);
    deps.out(r.card.id);
    return 0;
  }
  // FORK 2026-12-14: reopen also reaches a card dropped by mistake, which every other verb treats as gone.
  const got = boardCard(dir, area, rest[0], deps, { withDropped: sub === "reopen" });
  if (!got.card) {
    return got.code;
  }
  const card = got.card;
  let r;
  if (sub === "icon") {
    r = setIcon(dir, area.id, card.id, rest[1], now);
  } else if (sub === "link") {
    if (caller.kind === "ticket" && !holdsStepOf(card, me)) {
      deps.err(
        `${card.id} holds no step of this ticket: a ticket sets the link only on a card that holds one of its own steps`,
      );
      return 2;
    }
    r = setLink(dir, area.id, card.id, link, now);
  } else if (sub === "say") {
    const line = rest[1].replace(/\s+/g, " ").trim();
    if (line.length > LINE_MAX) {
      deps.err(
        `refused: the sentence is ${line.length} characters, ${LINE_MAX} at most; nothing was written`,
      );
      return 1;
    }
    r = sayCard(dir, area.id, card.id, { line, ...(link ? { link } : {}) }, now);
  } else if (sub === "drop") {
    r = dropCard(dir, area.id, card.id, flags.why.trim(), now);
  } else {
    r = reopenCard(dir, area.id, card.id, flags.why.trim(), now);
  }
  if (!r.ok) {
    deps.err(`nothing was written: ${boardWhy(r.why)}`);
    return 1;
  }
  deps.out(
    sub === "icon"
      ? `card ${card.id}: icon ${r.card.icon || "taken away (the page shows its default)"}`
      : sub === "link"
        ? `card ${card.id}: link "${link.label}"`
        : sub === "say"
          ? `card ${card.id} says: ${r.card.line}`
          : sub === "drop"
            ? `dropped card ${card.id}: "${card.title}" left the board`
            : `reopened card ${card.id}: "${card.title}" is back on the board (${reopenedWhat(r.was)})`,
  );
  return 0;
}

/** FORK 2026-12-14: what a reopen undid, in his words for the three ways a card leaves the work. */
function reopenedWhat(was) {
  const parts = [];
  if (was?.dismissed) {
    parts.push("it was dismissed");
  }
  if (was?.dropped) {
    parts.push("it was dropped by mistake");
  }
  if (was?.restarted?.length) {
    parts.push(`the quiet clock of ${was.restarted.join(", ")} starts again now`);
  }
  return parts.join("; ");
}

/**
 * `send --ask`: his ask becomes a `going` step of a card (`--card`, `--card-new`, else the ticket's open card,
 * else a new card titled from the ticket). A repeat counts on its step; a repeat of a card he dismissed reopens
 * that card. Never fails the send: a failed write prints `board: not written (<why>)`.
 */
function attachAsk(paths, ctx, me, area, key, flags, deps) {
  let why;
  try {
    why = attachSteps(paths, ctx, me, area, key, flags, deps);
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  }
  if (why) {
    deps.out(`board: not written (${why})`);
  }
}

/** attachAsk's writes -> null, or why nothing (more) was written. */
function attachSteps(paths, ctx, me, area, key, flags, deps) {
  const dir = taskCardsDirFor(paths.desk);
  const now = deps.now();
  const ticket = ticketRef(ctx, me, key);
  const ask = (flags.ask ?? "").trim();
  const reopen = (card) => {
    const r = reopenCard(dir, area.id, card.id, "he asked again", now);
    if (r.ok) {
      deps.out(`reopened card ${card.id} (he dismissed it ${hhmm(card.dismissedAt)})`);
    }
    return r;
  };
  let card = null;
  if (flags.card !== null) {
    const hit = findCard(dir, flags.card);
    if (!hit || hit.card.dropped || hit.area !== area.id) {
      return `no card ${flags.card} on the board of the area ${area.name}`;
    }
    card = hit.card;
    if (card.dismissedAt) {
      const r = reopen(card);
      if (!r.ok) {
        return boardWhy(r.why);
      }
      card = r.card;
    }
  } else if (flags.cardNew !== null) {
    const r = addCard(
      dir,
      area.id,
      {
        title: flags.cardNew.trim(),
        by: canon(me),
        ...(flags.icon !== null ? { icon: flags.icon } : {}),
      },
      now,
    );
    if (!r.ok) {
      return boardWhy(r.why);
    }
    card = r.card;
  } else {
    const gone = ask ? dismissedSimilar(dir, area.id, ask) : null;
    if (gone) {
      const r = reopen(gone.card);
      if (!r.ok) {
        return boardWhy(r.why);
      }
      card = r.card;
    } else {
      card = openCardForTicket(dir, area.id, ticket.key);
    }
    if (!card) {
      const title =
        ticket.title !== ticket.key
          ? oneLine(ticket.title, LABEL_MAX, { wordEnd: true }) || labelOf(ask)
          : labelOf(ask);
      const r = addCard(dir, area.id, { title, by: canon(me) }, now);
      if (!r.ok) {
        return boardWhy(r.why);
      }
      card = r.card;
    }
  }
  let step = null;
  if (flags.step !== null) {
    step = card.steps.find((st) => st.id === flags.step);
    if (!step) {
      return `no step ${flags.step} on the card ${card.id}`;
    }
  } else if (ask) {
    step = similarStep(card, ask);
  }
  if (step) {
    const r = setStep(
      dir,
      area.id,
      card.id,
      step.id,
      // FORK 2026-12-20: the step moves to the ticket this send goes to (checkChange says why).
      { again: true, ticket, ...(ask ? { ask } : {}) },
      now,
    );
    if (!r.ok) {
      return boardWhy(r.why);
    }
    deps.out(`repeat of step ${r.step.id} (asked ${r.step.asked}×)`);
  } else {
    const r = addStep(
      dir,
      area.id,
      card.id,
      { label: labelOf(ask), ask, ticket, state: "going", filedBy: "root" },
      now,
    );
    if (!r.ok) {
      return boardWhy(r.why);
    }
    step = r.step;
  }
  deps.out(`card ${card.id} step ${step.id}`);
  return null;
}

/**
 * The sweep's first section: the cards he dismissed (10.1) and discussed (10.2) since the previous sweep, every
 * dropped step (longest quiet first), then one count line.
 */
function boardSection(paths, area, live, previous, now, openWork, deps) {
  let cards;
  try {
    // FORK 2026-12-14: a step whose decision left the panel reads as going, as on the page (readStep).
    const openNeeds = openNeedSet(pendingDirFor(paths.desk));
    cards = readBoard(taskCardsDirFor(paths.desk), area.id)
      .cards.filter((c) => !c.dropped)
      .map((c) => ({ ...c, steps: c.steps.map((st) => readStep(st, openNeeds)) }));
  } catch (e) {
    deps.out(`board: unreadable (${e?.message ?? e})`);
    return;
  }
  const since = previous ?? now - PANEL_FIRST_SWEEP_MS;
  const open = cards.filter(isOpenCard);
  const keysOf = (c) => new Set(openSteps(c).flatMap((st) => (st.ticket ? [st.ticket.key] : [])));
  for (const c of cards
    .filter((x) => typeof x.dismissedAt === "number" && x.dismissedAt > since)
    .toSorted((a, b) => a.dismissedAt - b.dismissedAt)) {
    const elsewhere = new Set();
    for (const o of open.filter((x) => x.id !== c.id)) {
      for (const k of keysOf(o)) {
        elsewhere.add(k);
      }
    }
    const keys = [...keysOf(c)];
    const stop = keys.filter((k) => !elsewhere.has(k));
    const keep = keys.filter((k) => elsewhere.has(k));
    deps.out(
      `✋ dismissed by him ${hhmm(c.dismissedAt)} | ${c.id} | ${c.title} | stop: ${stop.join(", ") || "none"} | keep: ${keep.join(", ") || "none"}`,
    );
  }
  const talks = cards
    .flatMap((c) =>
      (Array.isArray(c.discussed) ? c.discussed : [])
        .filter((d) => typeof d?.at === "number" && d.at > since)
        .map((d) => ({ c, d })),
    )
    .toSorted((a, b) => a.d.at - b.d.at);
  for (const { c, d } of talks) {
    deps.out(
      `💬 discussed by him ${hhmm(d.at)} | ${c.id}${d.step ? ` step ${d.step}` : ""} | ${c.title}`,
    );
  }
  const dropped = cards
    .filter((c) => !c.dismissedAt)
    .flatMap((c) =>
      c.steps.flatMap((st) => {
        const d = stepDropped(st, now, live);
        return d ? [{ c, st, d }] : [];
      }),
    )
    .toSorted((a, b) => b.d.quietMs - a.d.quietMs);
  for (const { c, st, d } of dropped) {
    const quiet = ago(now - d.quietMs, now).replace(/ ago$/, "");
    deps.out(
      `⚠ dropped ${d.level} ${quiet} | ${c.id} ${c.title} | ${st.id} ${st.label} | ${st.ticket?.key ?? "no ticket"}`,
    );
  }
  if (open.length) {
    const steps = open.reduce((n, c) => n + openSteps(c).length, 0);
    deps.out(`board: ${open.length} cards, ${steps} open steps, ${dropped.length} dropped`);
  } else {
    deps.out(
      openWork
        ? "board: empty while tickets have open work: fill it from this sweep (contract rule 6)"
        : "board: empty",
    );
  }
}

/**
 * FORK 2026-12-13 (card summaries): the sweep's last section. The cards whose sentence is missing or older than
 * their last change, among the checked, not dismissed cards that changed in the last 3 days (finished ones too),
 * most needed first, at most SUMMARY_MAX. Each carries what the butler needs to write the sentence from the card
 * alone: the proofs of the done steps, what waits and on what, what changed since the sentence, his repeated
 * asks. Read only: nothing is rerun and nothing is written. `card say` sets lineAt and changedAt to one instant,
 * so a card it answers leaves this list (no loop).
 */
const SUMMARY_RECENT_MS = 3 * 86_400_000;
const SUMMARY_MAX = 4;
const SUMMARY_ROWS = 3;
const short = (s, n = 80) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Cards (as readBoard gives them) -> the section's lines, [] when no card needs a sentence. */
export function summaryLines(cards, now) {
  const want = cards
    .filter(
      (c) =>
        !c.dropped &&
        !c.dismissedAt &&
        !c.unchecked &&
        c.steps.length > 0 &&
        now - c.changedAt < SUMMARY_RECENT_MS &&
        (!c.line || c.lineAt === null || c.changedAt > c.lineAt),
    )
    .map((c) => {
      const waits = c.steps.some((st) => st.state === "needs-you" || st.state === "parked");
      const again = c.steps.some((st) => st.asked > 1);
      const rank = c.doneAt !== null ? 0 : waits ? 1 : again ? 2 : 3;
      return { c, rank, missing: !c.line };
    })
    .toSorted(
      (a, b) =>
        a.rank - b.rank || Number(b.missing) - Number(a.missing) || b.c.changedAt - a.c.changedAt,
    );
  if (!want.length) {
    return [];
  }
  const out = [];
  for (const { c, missing } of want.slice(0, SUMMARY_MAX)) {
    const done = c.steps.filter((st) => st.state === "done");
    const head = missing ? "missing" : `stale (said ${hhmm(c.lineAt)}: "${short(c.line, 60)}")`;
    out.push(
      `📝 summary ${head} | ${c.id} | ${c.title} | ${c.doneAt !== null ? "finished" : `done ${done.length}/${c.steps.length}`} | changed ${hhmm(c.changedAt)}`,
    );
    const rows = (label, list, fmt) => {
      for (const st of list.slice(0, SUMMARY_ROWS)) {
        out.push(`   ${label}: ${fmt(st)}`);
      }
      if (list.length > SUMMARY_ROWS) {
        out.push(`   ${label}: +${list.length - SUMMARY_ROWS} more`);
      }
    };
    rows("done", done, (st) => `${short(st.label, 60)} | proof: ${short(st.proof)}`);
    rows(
      "waits",
      c.steps.filter((st) => st.state === "needs-you" || st.state === "parked"),
      (st) =>
        st.state === "needs-you"
          ? `${short(st.label, 60)} | needs him (${st.need ?? "no item"})`
          : `${short(st.label, 60)} | parked on ${short(st.waitsFor)}${st.until ? ` until ${localMinute(st.until)}` : ""}`,
    );
    rows(
      "open",
      c.steps.filter((st) => ["todo", "going", "claimed"].includes(st.state)),
      (st) => `${short(st.label, 60)} (${st.state})`,
    );
    if (!missing) {
      rows(
        "changed since",
        c.steps.filter((st) => st.changedAt > c.lineAt),
        (st) => `${short(st.label, 60)} -> ${st.state}`,
      );
    }
    rows(
      "asked again",
      c.steps.filter((st) => st.asked > 1),
      (st) => `${short(st.label, 60)} ×${st.asked}: "${short(st.ask)}"`,
    );
  }
  if (want.length > SUMMARY_MAX) {
    out.push(
      `📝 +${want.length - SUMMARY_MAX} more cards need a sentence: ${want
        .slice(SUMMARY_MAX)
        .map((w) => w.c.id)
        .join(", ")}`,
    );
  }
  out.push(
    `→ write each with \`card say <card> "<the outcome first: what now exists or works, then the one blocker or next step>"\` (${LINE_MAX} characters, no history); details belong in step labels and proofs, a repeated ask stays its own step (\`card step … --again\`); write from the lines above, rerun nothing`,
  );
  return out;
}

function summarySection(paths, area, now, deps) {
  let cards;
  try {
    cards = readBoard(taskCardsDirFor(paths.desk), area.id).cards;
  } catch {
    return; // boardSection already said the board is unreadable
  }
  for (const line of summaryLines(cards, now)) {
    deps.out(line);
  }
}

/** A chat row a turn writes on its way: a tool call or its result (rows of the claude CLI keep its own spelling). */
const isToolStep = (m) =>
  m?.role === "toolResult" ||
  /^tool_?use$/i.test(m?.stopReason ?? "") ||
  (Array.isArray(m?.content) && /^tool/i.test(m.content.at(-1)?.type ?? ""));

/**
 * FORK 2026-12-24 (bug-log `wake-armed-with-no-turn`): true only when every sign the gateway has says that chat `key`
 * is idle: no live run, no prompt held or owed (a turn the worker opened by itself runs tools before its run shows),
 * and no tool step as its last row (a turn that calls this tool has one, and some providers' runs read `done` while
 * they work). A turn that ended silent leaves a tool step there too: the ledger lists that end until it hears of the next
 * turn, so it speaks only for a step that is not newer. A call that fails, a step with no time, or an older gateway without
 * the fields proves nothing: false.
 */
async function provenIdle(key, gw) {
  const read = (method, params) => gw.call(method, params, 10_000);
  const isMine = (e) => canon(e?.sessionKey) === key;
  try {
    const rows = (await read("sessions.list", { search: key }))?.sessions;
    const row = (Array.isArray(rows) ? rows : []).find((r) => canon(r?.key) === key);
    if (isBusy(row) !== false || row.status === "running" || row.pendingPrompts?.length) {
      return false;
    }
    const { open, silentEnds: silent } = await read("promptLedger.status", {});
    if (!Array.isArray(open) || open.some(isMine)) {
      return false;
    }
    const { messages } = await read("chat.history", { sessionKey: key, limit: 1 });
    if (!Array.isArray(messages)) {
      return false;
    }
    const last = messages.at(-1);
    const isOver = (e) => isMine(e) && Number.isFinite(last.timestamp) && last.timestamp <= e.at;
    return !isToolStep(last) || (Array.isArray(silent) && silent.some(isOver));
  } catch {
    return false;
  }
}

/**
 * FORK 2026-12-07 (wake from a ticket): a ticket arms the butler's wake on its own key toward its area's root, so
 * the root hears when this turn ends. Code, not prompt: the same armWake `send` uses, one path. The label is the
 * ticket's title as the tab or the pending request knows it, else "".
 * FORK 2026-12-24: refused when the ticket has no turn running. A script on a timer ran it for an idle ticket, took "the
 * butler is woken" for "the message is sent", and nothing was sent.
 */
async function cmdWake(ctx, me, flags, deps) {
  const caller = callerOf(ctx, me);
  if (!caller || caller.kind !== "ticket") {
    deps.err(
      !me
        ? "not a ticket: TC_SESSION_KEY is empty; run this from a ticket of an area that has a root"
        : caller
          ? `not a ticket: ${me} is the root of an area; wake is for a ticket, which arms the wake toward its root`
          : `not a ticket: ${me} is not a ticket of any area that has a root (the area switch must be on and the area book must name the root)`,
    );
    return 2;
  }
  for (let t = 1; await provenIdle(canon(me), deps.gw); t++) {
    if (t >= TRIES) {
      deps.err(
        `${canon(me)} has no turn running, so nothing was armed: \`wake\` arms a watcher for a running turn and does not send anything. To message a ticket from a script, use chat.send with an idempotency key`,
      );
      return 4;
    }
    await deps.sleep(RETRY_MS); // the run of a turn that just began can show a moment later
  }
  const title =
    ticketsOf(ctx, caller.root)
      .find((t) => t.key === canon(me))
      ?.title?.trim() || "";
  const task = flags.task === null ? "" : taskLineOf(flags.task);
  let wake;
  try {
    wake = await deps.armWake({
      ticketKey: me,
      rootKey: caller.root,
      label: title,
      ...(task ? { task } : {}),
    });
  } catch (e) {
    wake = { ok: false, why: e?.message ?? String(e), log: "" };
  }
  if (!wake?.ok) {
    deps.err(
      `the wake could not be armed (${wake?.why}; log ${wake?.log}): nothing is armed; try again`,
    );
    return 3;
  }
  deps.out("the butler is woken when this turn ends");
  return 0;
}

async function cmdOpen(paths, me, area, title, flags, deps) {
  let sid = "";
  for (let n = deps.now(); n; n = Math.floor(n / 36)) {
    sid = "0123456789abcdefghijklmnopqrstuvwxyz"[n % 36] + sid;
  }
  const late = lateOpens(paths, deps.now());
  const again = late.find((o) => o.root === canon(me) && o.title === title);
  const want = again?.key ?? `agent:main:tinker:${sid}`;
  const made = () => {
    const store = readJson(paths.sessions);
    return isObj(store) && (want in store || canon(want) in store);
  };
  let res;
  if (again && made()) {
    deps.err(
      `the gateway made ${want} after the last try for "${title}" timed out: taking that chat`,
    );
  } else {
    try {
      // No model: the owner's default and Thalamus decide. The label stays unique for the gateway.
      const model =
        flags.model && flags.model !== "auto"
          ? { model: flags.model, ...(flags.paid ? { paidModelOk: true } : {}) }
          : {};
      res = await deps.gw.call(
        "sessions.create",
        { key: want, label: `${title.slice(0, 200)} ${want.slice(-4)}`, ...model },
        60_000,
      );
    } catch (e) {
      // FORK 2026-12-13: a request that was SENT and timed out may still have made the chat under `want` (an orphan
      // chat outside the area, while this line said "nothing was filed"). The key is ours, so look in the session
      // store: there, the chat is filed as if the gateway had answered; absent, say which key could still appear.
      const sent = e?.kind === "no-answer" && /^no answer to /.test(e.message ?? "");
      if (!(sent && made())) {
        if (sent) {
          const entry = { root: canon(me), title, key: want, at: deps.now() };
          saveLateOpens(paths, [...late.filter((o) => o !== again), entry]);
        }
        deps.err(
          sent
            ? `the gateway did not answer in time (${e.message}); nothing was filed, and the chat may still appear as ${want}, outside the area. Run this same command again in a minute or two (same title): it takes that chat and makes no second one`
            : `the gateway did not create the chat (${e.message}); nothing was filed`,
        );
        return 4;
      }
      deps.err(`the gateway answered late (${e.message}), but it made ${want}: filing it`);
    }
  }
  if (again) {
    saveLateOpens(
      paths,
      late.filter((o) => o !== again),
    );
  }
  const key = canon(typeof res?.key === "string" ? res.key : want);
  fileTicketRequest(paths, { rootKey: me, key, title, now: deps.now() });
  rememberOpen(paths, { rootKey: me, key, now: deps.now() });
  deps.out(
    `ticket opened in the area ${area.name}: "${title}"; an open page draws its tab, a closed one at its next load`,
  );
  // Named at birth: a ticket with no name showed as "New chat" or as its label with the key suffix.
  await nameTicket(paths, key, title, flags.cardNew !== null ? flags.icon : null, "open", deps);
  deps.out(key);
  return 0;
}

async function cmdSend(paths, me, area, key, file, flags, deps) {
  let message;
  try {
    message = fs.readFileSync(file, "utf8");
  } catch (e) {
    deps.err(`cannot read the message file ${file}: ${e.code ?? e.message}`);
    return 1;
  }
  if (!message.trim()) {
    deps.err(`the message file ${file} is empty`);
    return 1;
  }
  const opened = recentOpens(paths, deps.now()).find(
    (o) => o.root === canon(me) && o.key === canon(key),
  );
  let ctx;
  for (let t = 1; ; t++) {
    ctx = loadContext(paths);
    if (isTicketOf(ctx, key, me)) {
      break;
    }
    if (!opened) {
      deps.err(notMyTicketLine(ctx, key, me, area));
      return 2;
    }
    if (t >= TRIES) {
      deps.err(
        `${canon(key)} was opened ${Math.round((deps.now() - opened.at) / 1000)} s ago and the page is still filing it in ${area.name}; nothing was sent, try again in a minute`,
      );
      return 4;
    }
    await deps.sleep(RETRY_MS);
  }
  if (chainSlaves(ctx.desk).has(canon(key))) {
    deps.err(
      `${canon(key)} is the slave of another chat's chain: its master briefs it; nothing was sent`,
    );
    return 2;
  }
  const prior = briefSentElsewhere(paths, { rootKey: me, key, message, now: deps.now() });
  if (prior) {
    deps.err(briefElsewhereLine(ctx, me, prior, "nothing was sent"));
    return 1;
  }
  let modelLine = null;
  if (flags.model) {
    // As the page's model picker sets it; "auto" gives the choice back to the owner's default and Thalamus.
    try {
      const res = await deps.gw.call("sessions.patch", {
        key: canon(key),
        model: flags.model === "auto" ? null : flags.model,
        ...(flags.paid ? { paidModelOk: true } : {}),
      });
      // FORK 2026-12-17: the butler's line names the model the ticket runs on (contract rule 4). A patch to the
      // default model stores no pin (sessions-patch.ts isDefault): a send with --model claude-code/claude-opus-5-5
      // left the ticket on Auto, pace ran the turn on GPT Sol, and the reply told the owner Opus.
      modelLine =
        flags.model === "auto"
          ? "model: Auto (Thalamus picks it each turn)"
          : res?.entry?.modelOverride
            ? `model: ${res.entry.modelOverride} pinned`
            : `model: Auto, not ${flags.model}: it is the default model, so no pin is stored and Thalamus may run a turn on another model`;
    } catch (e) {
      deps.err(
        `the gateway did not set the model ${flags.model} on ${canon(key)} (${e.message}); nothing was sent`,
      );
      return 4;
    }
  }
  const asleep = !openTabOf(ctx.desk, key);
  let wake = null;
  if (!flags.noWake) {
    const ticketTitle = ticketsOf(ctx, me)
      .find((t) => t.key === canon(key))
      ?.title?.trim();
    const task = taskLineOf(flags.ask ?? askLineOf(message));
    wake = await deps.armWake({
      ticketKey: key,
      rootKey: me,
      label: ticketTitle || undefined,
      ...(task ? { task } : {}),
    });
    if (wake.ok && task) {
      wake.task = task;
    }
    if (!wake.ok) {
      deps.err(
        `the wake could not be armed (${wake.why}; log ${wake.log}): nothing was sent; try again, or pass --no-wake for a question you answer in this turn`,
      );
      return 3;
    }
  }
  const rootTitle = openTabOf(ctx.desk, me)?.title;
  const label = (typeof rootTitle === "string" && rootTitle.trim()) || area.name;
  const params = {
    key: canon(key),
    message: AGENT_MARK.test(message) ? message : `${markOf(label)} ${message}`,
    fromSessionKey: canon(me),
    idempotencyKey: `ticket-${crypto.randomUUID()}`,
    ...(flags.thinking ? { thinking: flags.thinking } : {}),
  };
  let res;
  for (let t = 1; ; t++) {
    try {
      res = await deps.gw.call("sessions.send", params, 60_000);
      break;
    } catch (e) {
      if (e.kind !== "refused") {
        deps.err(
          `no answer from the gateway to the send (${e.message}); it may have landed: \`read ${canon(key)}\` before sending again${wake ? ` (the wake ${wake.unit} stays armed)` : ""}`,
        );
        return 4;
      }
      if (t >= TRIES) {
        if (wake) {
          deps.disarmWake(wake.unit);
        }
        deps.err(`the gateway refused the send ${TRIES} times, nothing was sent: ${e.message}`);
        return 4;
      }
      await deps.sleep(RETRY_MS);
    }
  }
  let card = "";
  if (asleep && pendingFor(loadContext(paths).requests, me, key).length === 0) {
    fileTicketRequest(paths, { rootKey: me, key, now: deps.now() });
    card = "; asleep, so its card was asked back on the page";
  } else if (asleep) {
    card = "; asleep, its card is already asked back on the page";
  }
  const run = typeof res?.runId === "string" ? ` (run ${res.runId})` : "";
  deps.out(`sent to ${canon(key)}${run}${card}`);
  try {
    rememberSend(paths, { rootKey: me, key, message, now: deps.now() });
  } catch {
    // The note only guards the next send; a failed write never fails a send that went out.
  }
  deps.out(
    wake
      ? `wake armed: unit ${wake.unit}, log ${wake.log}; its turn end wakes this chat${wake.task ? ` with the task line "${wake.task}"` : ""} (stop: systemctl --user stop ${wake.unit})`
      : "no wake (--no-wake): read the answer with `read` in this turn",
  );
  // FORK 2026-12-11 (tasks panel): his ask goes on the board; a failed write never fails the send.
  if (flags.ask !== null || flags.step !== null) {
    attachAsk(paths, ctx, me, area, key, flags, deps);
  }
  // FORK 2026-12-18: the ticket takes the subject of the task it was just handed (the card this send carries).
  // A send with no card (a general order, a quick question) leaves the name as it is.
  if (flags.cardNew !== null) {
    await nameTicket(paths, key, flags.cardNew, flags.icon, "send", deps);
  } else if (flags.card !== null) {
    const hit = findCard(taskCardsDirFor(paths.desk), flags.card);
    // A card several workers share (seven J-series workers on one) names none of them: its title would give them
    // all one name. Each keeps the name that tells it apart.
    const shared = (hit?.card.steps ?? []).some(
      (s) => typeof s?.ticket?.key === "string" && canon(s.ticket.key) !== canon(key),
    );
    if (hit && !hit.card.dropped && shared) {
      deps.out("name: kept (send: the card is shared with other workers)");
    } else if (hit && !hit.card.dropped) {
      await nameTicket(paths, key, hit.card.title, hit.card.icon, "send", deps);
    }
  }
  if (modelLine) {
    deps.out(modelLine);
  }
  deps.out(await busyBesideLine(ctx, me, key, deps));
  const seat = seatRoomLine(deps);
  if (seat) {
    deps.out(seat);
  }
  return 0;
}

/**
 * FORK 2026-12-23: the ticket's steps still to move on its area's board, one line each, and the close command. A
 * completion wake names the ticket alone; the butler spent `card list` (no step ids), a refused
 * `card step <card> done` and `card show` to close one step.
 */
function ticketStepLines(paths, area, key) {
  let cards;
  try {
    cards = readBoard(taskCardsDirFor(paths.desk), area.id).cards.filter((c) => !c.dropped);
  } catch (e) {
    return [`board: unreadable (${e?.message ?? e})`];
  }
  const held = cards.flatMap((c) =>
    openSteps(c)
      .filter((st) => st.ticket?.key === canon(key))
      .map((st) => ({ card: c.id, st })),
  );
  const lines = held.map(({ card, st }) => {
    const waits = waitsForOf(st);
    return `on the board: card ${card} step ${st.id} ${st.state} "${st.label}"${waits ? `, ${waits}` : ""}`;
  });
  // One step (the usual case) gets its own command; a standing ticket's many steps share one form.
  if (held.length === 1) {
    lines[0] += `; close it with: card step ${held[0].card} ${held[0].st.id} --done --proof "<check>"`;
  } else if (held.length > 1) {
    lines.push('close one with: card step <card> <step> --done --proof "<check>"');
  }
  return lines;
}

async function cmdRead(paths, ctx, me, area, key, n, deps) {
  if (!isTicketOf(ctx, key, me)) {
    deps.err(notMyTicketLine(ctx, key, me, area));
    return 2;
  }
  for (const line of ticketStepLines(paths, area, key)) {
    deps.out(line);
  }
  let res;
  try {
    res = await deps.gw.call("chat.history", {
      sessionKey: canon(key),
      limit: Math.min(1000, Math.max(40, n * 10)),
      maxChars: 30_000,
    });
  } catch (e) {
    deps.err(`the gateway did not give the history of ${canon(key)}: ${e.message}`);
    return 4;
  }
  const msgs = res?.messages ?? [];
  const said = (m) => m?.role === "assistant" && textOf(m).trim();
  const answers = msgs.filter(said).slice(-n);
  if (!answers.length) {
    deps.out(`no answer yet in ${canon(key)}`);
    return 0;
  }
  answers.forEach((m, i) => {
    const at = typeof m.timestamp === "number" ? ` · ${minute(m.timestamp)}` : "";
    deps.out(`--- answer ${i + 1} of ${answers.length}${at}`);
    deps.out(textOf(m).trim());
  });
  // 2026-12-24: a worker's final reply split by a late tool call left only its last paragraph here, and
  // the root spent three more calls finding the rest. Say what the last turn wrote above what is shown.
  const turnStart = msgs.findLastIndex((m) => m?.role === "user") + 1;
  const inTurn = msgs.slice(turnStart).filter(said).length;
  const hidden = inTurn - Math.min(n, inTurn);
  if (hidden > 0) {
    deps.out(
      `(its last turn wrote ${hidden} more text block${hidden === 1 ? "" : "s"} above this; \`read ${key} ${n + hidden}\` shows them)`,
    );
  }
  return 0;
}

// ─── report: the reports in the butler's own chat, folded or open (2026-12-06, report acts round 2) ───

const REPORT_ROWS = 200;
/** Local wall time as `11:05`, "--:--" when unknown. */
const hhmm = (ms) => {
  if (!Number.isFinite(ms)) {
    return "--:--";
  }
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

/** The marks of the caller's own chat, whichever form of its key the page wrote: key -> { mark, sessions }. */
function marksOfChat(dir, me) {
  const out = new Map();
  for (const [session, marks] of Object.entries(readMarkInfo(dir))) {
    if (canon(session) !== canon(me)) {
      continue;
    }
    for (const [key, mark] of Object.entries(marks)) {
      const had = out.get(key);
      if (!had || mark.at > had.mark.at) {
        out.set(key, { mark, sessions: [...(had?.sessions ?? []), session] });
      } else {
        had.sessions.push(session);
      }
    }
  }
  return out;
}

// FORK 2026-12-13 (response receipts): has HE seen each report? Only his own act on a page writes a receipt; a fold
// (yours with `report collapse`, or his Dismiss) is a separate mark. Read from the file: no wake, no event.
const RECEIPT_RANK = { unseen: 0, glimpsed: 1, read: 2 };
/** The receipts of the caller's own chat, whichever form of its key the page wrote: key -> "glimpsed" | "read". */
function receiptsOfChat(dir, me) {
  const out = new Map();
  for (const [session, byKey] of Object.entries(readReceipts(dir))) {
    if (canon(session) !== canon(me)) {
      continue;
    }
    for (const [key, r] of Object.entries(byKey)) {
      if (RECEIPT_RANK[r.state] > RECEIPT_RANK[out.get(key) ?? "unseen"]) {
        out.set(key, r.state);
      }
    }
  }
  return out;
}

const foldedLine = (mark) =>
  mark.by === "butler"
    ? `collapsed by you (${mark.why}) ${hhmm(mark.at)}`
    : `dismissed by him ${hhmm(mark.at)}`;
const reportName = (r) => [r.label, r.task || r.title].filter(Boolean).join(" · ");

/** The complete reports of the caller's chat with their marks, oldest first; { why } when the gateway fails. */
async function chatReports(dir, me, deps) {
  let res;
  try {
    res = await deps.gw.call("chat.history", { sessionKey: canon(me), limit: REPORT_ROWS });
  } catch (e) {
    return { why: `the gateway did not give this chat's history: ${e.message}` };
  }
  // The caller runs this from its own turn, so its last exchange is still being written.
  const marks = marksOfChat(dir, me);
  const receipts = receiptsOfChat(dir, me);
  const reports = reportsOf(res?.messages ?? [], { tailInFlight: true })
    .filter((r) => r.key)
    .map((r) => ({
      ...r,
      mark: marks.get(r.key)?.mark ?? null,
      // A Dismiss of his from before receipts existed (an owner's fold, no receipt) was his reading, as on the page.
      receipt: receipts.get(r.key) ?? (marks.get(r.key)?.mark?.by === "owner" ? "read" : "unseen"),
    }));
  return { reports, marks };
}

async function reportList(dir, me, flags, deps) {
  const got = await chatReports(dir, me, deps);
  if (got.why) {
    deps.err(got.why);
    return 4;
  }
  const folded = got.reports.filter((r) => r.mark);
  const shown = flags.all ? got.reports : got.reports.filter((r) => !r.mark);
  if (flags.json) {
    deps.out(
      JSON.stringify(
        {
          chat: canon(me),
          reports: shown.map((r) => ({
            key: r.key,
            at: r.at,
            // FORK 2026-12-06 (report open, C7): `from` is the ticket's key on the wake (null when it names
            // none); who opened the report, which round 2 gave as `from`, is `label`.
            from: r.from,
            // FORK 2026-12-28 (joined wakes): every ticket of the report with its own task; one for a single wake.
            wakes: r.wakes,
            label: r.label,
            task: r.task,
            title: r.title,
            state: !r.mark ? "open" : r.mark.by === "butler" ? "collapsed" : "dismissed",
            ...(r.mark ? { mark: r.mark } : {}),
            // FORK 2026-12-13 (response receipts): "unseen", "glimpsed" or "read", by HIS acts only.
            receipt: r.receipt,
          })),
          folded: folded.length,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  if (got.reports.length === 0) {
    deps.out("no reports in this chat yet");
    return 0;
  }
  for (const r of shown) {
    deps.out(
      `${r.key}  ${hhmm(r.at)}  ${reportName(r)}  —  ${r.mark ? foldedLine(r.mark) : "open"}`,
    );
  }
  if (!flags.all) {
    deps.out(
      `${shown.length} open; ${folded.length} folded${folded.length ? " (report list --all shows them)" : ""}`,
    );
  }
  return 0;
}

async function reportCollapse(dir, me, keys, flags, deps) {
  if (!MARK_WHYS.includes(flags.why)) {
    deps.err(`--why must be one of ${MARK_WHYS.join(", ")}; nothing was folded`);
    return 1;
  }
  const got = await chatReports(dir, me, deps);
  if (got.why) {
    deps.err(`${got.why}; nothing was folded`);
    return 4;
  }
  const byKey = new Map(got.reports.map((r) => [r.key, r]));
  const unknown = keys.filter((k) => !byKey.has(k));
  if (unknown.length) {
    deps.err(
      `no report ${unknown.join(", ")} in this chat (\`report list --all\` shows the keys); nothing was folded`,
    );
    return 1;
  }
  const now = deps.now();
  for (const key of new Set(keys)) {
    const r = byKey.get(key);
    if (r.mark) {
      deps.out(`${key} is already folded: ${foldedLine(r.mark)}`);
      continue;
    }
    const set = setRead(dir, canon(me), key, true, now, {
      by: "butler",
      why: flags.why,
      ...(flags.note !== null ? { note: flags.note } : {}),
      title: r.label,
      task: r.task || r.title,
    });
    if (!set.ok) {
      deps.err(`${key} was not folded: ${PLAIN_MARK_WHY[set.why] ?? set.why}`);
      return 1;
    }
    deps.out(`collapsed ${key}: ${reportName(r)} (${flags.why}); he opens it with a tap`);
  }
  return 0;
}

const PLAIN_MARK_WHY = {
  busy: "the marks file stayed locked for 2 s; try again",
  unreadable: "the marks file cannot be read, so nothing is written over it",
};

function reportOpen(dir, me, keys, deps) {
  const marks = marksOfChat(dir, me);
  const unknown = keys.filter((k) => !marks.has(k));
  if (unknown.length) {
    deps.err(`${unknown.join(", ")} is not folded in this chat; nothing was opened`);
    return 1;
  }
  for (const key of new Set(keys)) {
    for (const session of marks.get(key).sessions) {
      const r = setRead(dir, session, key, false, deps.now());
      if (!r.ok) {
        deps.err(`${key} was not opened: ${PLAIN_MARK_WHY[r.why] ?? r.why}`);
        return 1;
      }
    }
    deps.out(`opened ${key}: he sees it whole again`);
  }
  return 0;
}

function cmdReport(paths, me, sub, keys, flags, deps) {
  const dir = pendingDirFor(paths.desk);
  if (sub === "list") {
    return reportList(dir, me, flags, deps);
  }
  if (sub === "collapse") {
    return reportCollapse(dir, me, keys, flags, deps);
  }
  return reportOpen(dir, me, keys, deps);
}

/**
 * FORK 2026-12-06 (report acts, round 2): the sweep's section after the panel. The reports he dismissed in this
 * chat since the previous sweep: he has seen them, so the butler does not raise them again without a reason.
 */
function dismissedSection(paths, me, since, deps) {
  const entries = [...marksOfChat(pendingDirFor(paths.desk), me)]
    .filter(([, { mark }]) => mark.by === "owner" && mark.at > since)
    .toSorted(([, a], [, b]) => a.mark.at - b.mark.at);
  if (!entries.length) {
    return;
  }
  deps.out(
    "He dismissed since your last sweep (seen: raise again only what blocks work or has a closing time):",
  );
  for (const [key, { mark }] of entries) {
    deps.out(`  ${hhmm(mark.at)}  ${[mark.title || key, mark.task].filter(Boolean).join(" · ")}`);
  }
}

/** The flags of `need` that take a value; --option repeats. */
const NEED_VALUE_FLAGS = {
  "--title": "title",
  "--why": "why",
  "--ticket": "ticket",
  "--before": "before",
  "--note": "note",
  "--ask": "ask",
  "--again": "again",
  "--task": "task",
};
// FORK 2026-12-11 (tasks panel): the flags of `card` and of send's board part.
const CARD_VALUE_FLAGS = {
  "--label": "label",
  "--link": "link",
  "--proof": "proof",
  "--waits-for": "waitsFor",
  "--until": "until",
  "--needs": "needs",
  "--card": "card",
  "--card-new": "cardNew",
  "--step": "step",
  "--icon": "icon",
};
const STEP_STATE_FLAGS = {
  "--going": "going",
  "--claimed": "claimed",
  "--done": "done",
  "--parked": "parked",
};
/** Which `need` flags each subcommand takes. */
const NEED_FLAGS = {
  add: ["title", "why", "ticket", "before", "options", "again"],
  list: ["all", "json"],
  drop: ["why"],
};

function parseArgs(argv) {
  const flags = {
    json: false,
    noWake: false,
    thinking: null,
    model: null,
    all: false,
    title: null,
    why: null,
    ticket: null,
    before: null,
    note: null,
    ask: null,
    again: null,
    task: null,
    options: [],
    label: null,
    link: null,
    proof: null,
    waitsFor: null,
    until: null,
    needs: null,
    card: null,
    cardNew: null,
    step: null,
    icon: null,
    going: false,
    claimed: false,
    done: false,
    parked: false,
    yes: false,
    idle: false,
    dryRun: false,
    send: false,
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      flags.json = true;
    } else if (a === "--all") {
      flags.all = true;
    } else if (a === "--option") {
      const v = argv[++i];
      if (v === undefined) {
        return null;
      }
      flags.options.push(v);
    } else if (a === "--again" && (argv[0] === "send" || argv[0] === "card")) {
      // FORK 2026-12-11 (tasks panel): bare on send; on card, his new words are optional.
      const v = argv[i + 1];
      if (argv[0] === "card" && v !== undefined && !v.startsWith("--")) {
        flags.again = v;
        i++;
      } else {
        flags.again = "";
      }
    } else if (Object.hasOwn(STEP_STATE_FLAGS, a)) {
      flags[STEP_STATE_FLAGS[a]] = true;
    } else if (Object.hasOwn(CARD_VALUE_FLAGS, a)) {
      const v = argv[++i];
      if (v === undefined) {
        return null;
      }
      flags[CARD_VALUE_FLAGS[a]] = v;
    } else if (Object.hasOwn(NEED_VALUE_FLAGS, a)) {
      const v = argv[++i];
      if (v === undefined) {
        return null;
      }
      flags[NEED_VALUE_FLAGS[a]] = v;
    } else if (a === "--no-wake") {
      flags.noWake = true;
    } else if (a === "--yes") {
      flags.yes = true;
    } else if (a === "--idle") {
      flags.idle = true;
    } else if (a === "--dry-run") {
      flags.dryRun = true;
    } else if (a === "--send" && argv[0] === "card") {
      flags.send = true;
    } else if (a === "--thinking") {
      flags.thinking = argv[++i] ?? "";
      if (!flags.thinking) {
        return null;
      }
    } else if (a === "--paid") {
      flags.paid = true;
    } else if (a === "--model") {
      flags.model = argv[++i] ?? "";
      if (!flags.model) {
        return null;
      }
    } else if (a.startsWith("--")) {
      return null;
    } else {
      pos.push(a);
    }
  }
  // Pay-per-token models (DeepInfra, OpenRouter, Moonshot, any Kimi) cost far more than the flat seats
  // (owner, 2026-12-08): a butler names one only with --paid, never as a stand-in while Claude is out.
  // `model <key> <id>` and `model --idle <id>` carry the model as a positional, so they are checked too.
  const named = pos[0] === "model" ? [flags.model, pos[pos.length - 1]] : [flags.model];
  const paid = named.find((m) => isPayPerTokenModelId(m));
  if (paid && !flags.paid) {
    process.stderr.write(
      `refused: ${paid} is pay-per-token (billed per token, far dearer than the flat seats); name it only when the owner asked, with --paid\n`,
    );
    process.exit(2);
  }
  return { cmd: pos[0], args: pos.slice(1), flags };
}

/** A model id billed per token from the owner's money: a DeepInfra, OpenRouter or Moonshot route, or any Kimi
 *  (the `kimi` alias included). Same rule as isPayPerTokenModel in src/shared/thalamus-supply.ts. */
export function isPayPerTokenModelId(id) {
  const m = typeof id === "string" ? id.trim() : "";
  return /^(deepinfra|openrouter|moonshot)\//i.test(m) || /kimi/i.test(m);
}

/** The flags of need, report and send --ask set on this command line. */
function needFlagsSet(flags) {
  return Object.entries({
    all: flags.all,
    title: flags.title !== null,
    why: flags.why !== null,
    ticket: flags.ticket !== null,
    before: flags.before !== null,
    options: flags.options.length > 0,
    note: flags.note !== null,
    ask: flags.ask !== null,
    again: flags.again !== null,
    task: flags.task !== null,
    idle: flags.idle,
    label: flags.label !== null,
    link: flags.link !== null,
    proof: flags.proof !== null,
    waitsFor: flags.waitsFor !== null,
    until: flags.until !== null,
    needs: flags.needs !== null,
    card: flags.card !== null,
    cardNew: flags.cardNew !== null,
    step: flags.step !== null,
    icon: flags.icon !== null,
    going: flags.going,
    claimed: flags.claimed,
    done: flags.done,
    parked: flags.parked,
    send: flags.send === true,
  })
    .filter(([, on]) => on)
    .map(([k]) => k);
}

/** need add (flags, or one file and no item flags) | need list | need drop <id>, each with only its own flags. */
function needUsageOk(args, flags) {
  const [sub, ...rest] = args;
  const allowed = NEED_FLAGS[sub];
  if (!allowed) {
    return false;
  }
  const set = needFlagsSet(flags);
  if (flags.json && !allowed.includes("json")) {
    set.push("json");
  }
  if (!set.every((k) => allowed.includes(k)) || flags.noWake || flags.thinking || flags.model) {
    return false;
  }
  if (sub === "add") {
    return rest.length === 0 || (rest.length === 1 && set.length === 0);
  }
  return sub === "list" ? rest.length === 0 : rest.length === 1 && rest[0].trim() !== "";
}

/** FORK 2026-12-11 (tasks panel): which flags each `card` form takes (`move` = card step <card> <step>). */
const CARD_FLAGS = {
  add: ["title", "link", "icon"],
  icon: [],
  stepAdd: ["label", "ask", "ticket"],
  move: ["going", "claimed", "done", "proof", "parked", "waitsFor", "until", "needs", "again"],
  say: ["link"],
  link: [],
  list: ["all", "json"],
  show: [],
  drop: ["why"],
  reopen: ["why"],
  stuck: ["send"],
};
const filled = (v) => typeof v === "string" && v.trim() !== "";

/** card add | step add | step move (exactly one move) | say | link | list | drop | reopen, each with its own flags. */
function cardUsageOk(args, flags) {
  const [sub, ...rest] = args;
  if (flags.noWake || flags.thinking || flags.model || flags.paid || flags.yes) {
    return false;
  }
  const form = sub === "step" ? (rest[1] === "add" ? "stepAdd" : "move") : sub;
  const allowed = CARD_FLAGS[form];
  if (!allowed) {
    return false;
  }
  const set = needFlagsSet(flags);
  if (flags.json) {
    set.push("json");
  }
  if (!set.every((k) => allowed.includes(k))) {
    return false;
  }
  switch (form) {
    case "add":
      return rest.length === 0 && filled(flags.title);
    case "stepAdd":
      return rest.length === 2 && filled(rest[0]) && filled(flags.label) && filled(flags.ask);
    case "move": {
      const moves = ["going", "claimed", "done", "parked", "needs", "again"].filter((k) =>
        set.includes(k),
      );
      return (
        rest.length === 2 &&
        filled(rest[0]) &&
        filled(rest[1]) &&
        moves.length === 1 &&
        (!set.includes("proof") || moves[0] === "done" || moves[0] === "claimed") &&
        (!set.some((k) => k === "waitsFor" || k === "until") || moves[0] === "parked")
      );
    }
    case "say":
    case "link":
      return rest.length === 2 && filled(rest[0]) && filled(rest[1]);
    case "icon":
      return rest.length === 2 && filled(rest[0]);
    case "list":
      return rest.length === 0;
    case "show":
      return rest.length === 1 && filled(rest[0]);
    case "stuck":
      return rest.length === 0 || (rest.length === 1 && filled(rest[0]));
    default:
      return rest.length === 1 && filled(rest[0]) && filled(flags.why);
  }
}

/** send's board flags: --card or --card-new (with an --ask), --step only with --card and --again. */
function sendBoardOk(flags) {
  if (flags.card !== null && flags.cardNew !== null) {
    return false;
  }
  if (flags.icon !== null && (flags.cardNew === null || !filled(flags.icon))) {
    return false;
  }
  if ((flags.step !== null) !== (flags.again !== null)) {
    return false;
  }
  if (flags.step !== null && (flags.card === null || !filled(flags.step))) {
    return false;
  }
  if (flags.cardNew !== null && (!filled(flags.cardNew) || flags.ask === null)) {
    return false;
  }
  return flags.card === null || (filled(flags.card) && (flags.ask !== null || flags.step !== null));
}

/** Which `report` flags each subcommand takes. */
const REPORT_FLAGS = { list: ["all", "json"], collapse: ["why", "note"], open: [] };

/** report list | report collapse <key…> --why <why> [--note] | report open <key…>, each with only its own flags. */
function reportUsageOk(args, flags) {
  const [sub, ...keys] = args;
  const allowed = REPORT_FLAGS[sub];
  if (!allowed || flags.noWake || flags.thinking || flags.model) {
    return false;
  }
  const set = needFlagsSet(flags);
  if (flags.json) {
    set.push("json");
  }
  if (!set.every((k) => allowed.includes(k))) {
    return false;
  }
  if (sub === "list") {
    return keys.length === 0;
  }
  return (
    keys.length > 0 &&
    keys.every((k) => k.trim() !== "") &&
    (sub !== "collapse" || flags.why !== null)
  );
}

/** -> exit code. deps: { env, gw, armWake, disarmWake, sleep, now, out, err }. */
// ─── ticket controls (FORK 2026-12-08) ───
// The same verbs as the ticket card's controls on the page (tinker-ui tickets-rail.ts): stop a ticket that is
// thinking (its turn and the child runs it started), set its model or effort, close its tab, delete it, and read
// each ticket's tokens. Only a ticket of the caller's own area, from the area's root.

const CONTROL_CMDS = new Set(["stop", "model", "effort", "close", "delete", "usage"]);

/** usage: no key; stop, close: a key; model, effort: a key and a value; model --idle: a value; delete: a key and --yes. */
function controlUsageOk(cmd, args, flags) {
  const extra =
    flags.noWake ||
    flags.thinking ||
    flags.model ||
    flags.all ||
    (cmd !== "delete" && flags.yes) ||
    (cmd !== "model" && flags.idle);
  if (extra || (cmd !== "usage" && flags.json)) {
    return false;
  }
  if (cmd === "usage") {
    return args.length === 0;
  }
  if (cmd === "model" && flags.idle) {
    return args.length === 1 && !!args[0].trim();
  }
  if (cmd === "model" || cmd === "effort") {
    return args.length === 2 && !!args[1].trim() && !flags.idle;
  }
  return args.length === 1;
}

/** Stop the ticket's turn, then its running child runs. Returns {aborted, killed} or null when the gateway failed. */
async function stopTicket(key, deps) {
  let aborted = false;
  try {
    const r = await deps.gw.call("chat.abort", { sessionKey: key });
    aborted = r?.aborted === true;
  } catch (e) {
    deps.err(`the gateway did not stop ${key}: ${e.message}`);
    return null;
  }
  let killed = 0;
  let tasks = 0;
  try {
    const r = await deps.gw.call("fork.subagents.stopChat", { sessionKey: key });
    killed = Number(r?.killed) || 0;
    tasks = Number(r?.tasks) || 0;
  } catch (e) {
    deps.err(`the turn of ${key} is stopped, its helpers maybe not: ${e.message}`);
  }
  return { aborted, killed, tasks, jobs: stopLongjobsOf(key, deps) };
}

// FORK 2026-12-16: a stopped ticket's long jobs kept running and the board still counted the ticket as working, so the
// owner had to ask twice; a plain `systemctl stop` of them would have woken the ticket with the job's own wake text,
// which can start new work. The longjob tool's `stop --no-wake` ends them with no wake and an end record the board
// reads as stopped. Returns how many it ended: 0 when the ticket has no running job or the tool is not installed.
function stopLongjobsOf(key, deps) {
  const script = deps.longjobScript;
  if (!deps.longjobRoot || !script || !fs.existsSync(script)) {
    return 0;
  }
  const k = canon(key);
  if (!runningJobChats(deps.longjobRoot, deps.now ? deps.now() : Date.now()).has(k)) {
    return 0;
  }
  const r = (deps.run ?? spawnSync)(
    process.execPath,
    [script, "stop", "--session", k, "--no-wake", "--why", `ticket ${k} stopped`],
    { encoding: "utf8", timeout: 120_000 },
  );
  const out = String(r?.stdout ?? "");
  if (r?.status !== 0) {
    deps.err(`the long jobs of ${key} did not all stop: ${(out + String(r?.stderr ?? "")).trim()}`);
  }
  return out.split("\n").filter((l) => l.includes(": stopped, no wake")).length;
}

/** Pin every idle ticket of the area; a busy ticket is left. Gateway unknown busy is left too. */
async function cmdModelIdle(ctx, me, area, value, deps) {
  const v = value.trim();
  const auto = v.toLowerCase() === "auto";
  const tickets = ticketsOf(ctx, me);
  const live = await liveFields(
    deps.gw,
    tickets.map((t) => t.key),
  );
  if (live.why) {
    deps.err(`the gateway did not list tickets (${live.why}); nothing was pinned`);
    return 4;
  }
  const idle = [];
  const busy = [];
  const unknown = [];
  for (const t of tickets) {
    const b = isBusy(live.byKey?.get(t.key));
    if (b === true) {
      busy.push(t);
    } else if (b === false) {
      idle.push(t);
    } else {
      unknown.push(t);
    }
  }
  let ok = 0;
  for (const t of idle) {
    try {
      await deps.gw.call("sessions.patch", {
        key: t.key,
        model: auto ? null : v,
        ...(deps.flags?.paid ? { paidModelOk: true } : {}),
      });
      ok += 1;
    } catch (e) {
      deps.err(`the gateway did not set the model of ${t.key} to ${v}: ${e.message}`);
      return 4;
    }
  }
  const shown = auto ? "Auto" : v.replace(/^.*\//, "");
  const left = busy.length + unknown.length;
  const leftBit = left
    ? `; left ${busy.length} busy${unknown.length ? `, ${unknown.length} unknown` : ""}`
    : "";
  deps.out(`pinned ${ok} idle ticket${ok === 1 ? "" : "s"} to ${shown}${leftBit}`);
  return 0;
}

async function cmdControl(paths, me, cmd, key, value, deps) {
  if (cmd === "stop") {
    const r = await stopTicket(key, deps);
    if (!r) {
      return 4;
    }
    deps.out(
      r.aborted || r.killed || r.tasks || r.jobs
        ? `stopped ${key}: ${r.aborted ? "its turn" : "no turn was running"}, ${r.killed} helper${r.killed === 1 ? "" : "s"}, ${r.tasks} background job${r.tasks === 1 ? "" : "s"}${r.jobs ? `, ${r.jobs} long job${r.jobs === 1 ? "" : "s"} ended without a wake` : ""}`
        : `${key} was not thinking and had no helper or background job running; nothing to stop`,
    );
    return 0;
  }
  if (cmd === "model" || cmd === "effort") {
    const v = value.trim();
    const auto = v.toLowerCase() === "auto";
    const patch =
      cmd === "model"
        ? { key, model: auto ? null : v, ...(deps.flags?.paid ? { paidModelOk: true } : {}) }
        : { key, thinkingLevel: auto ? null : v };
    let res;
    try {
      res = await deps.gw.call("sessions.patch", patch);
    } catch (e) {
      deps.err(`the gateway did not set the ${cmd} of ${key} to ${v}: ${e.message}`);
      return 4;
    }
    if (cmd === "effort") {
      deps.out(
        auto
          ? `${key}: effort Auto (Thalamus sets it each turn)`
          : `${key}: effort ${res?.entry?.thinkingLevel ?? v} on every turn from the next one`,
      );
    } else if (auto) {
      deps.out(`${key}: model Auto (Thalamus picks it each turn)`);
    } else if (!res?.entry?.modelOverride) {
      // A patch to the default model stores no pin: it clears the override (sessions-patch.ts isDefault).
      deps.out(
        `${key}: ${v} is the default model, so no pin is stored: the ticket is on Auto and Thalamus may still pick another model`,
      );
    } else {
      deps.out(`${key}: model ${res.entry.modelOverride} from the next turn`);
    }
    return 0;
  }
  if (cmd === "close") {
    fileControlRequest(paths, { rootKey: me, key, now: deps.now() });
    deps.out(
      `${key}: its tab closes (an open page within seconds, a closed one at its next load); the chat is kept and wakes from Asleep`,
    );
    return 0;
  }
  // delete
  if (!deps.flags?.yes) {
    deps.err(
      `delete removes ${key} from its area for good (the transcript is archived, not erased): add --yes to do it`,
    );
    return 1;
  }
  const r = await stopTicket(key, deps);
  if (!r) {
    return 4;
  }
  fileControlRequest(paths, { rootKey: me, key, now: deps.now() });
  try {
    await deps.gw.call("sessions.delete", { key, deleteTranscript: false }, 120_000);
  } catch (e) {
    deps.err(`the gateway did not delete ${key}: ${e.message}`);
    return 4;
  }
  deps.out(
    `deleted ${key}${r.aborted || r.killed ? ` (stopped first: ${r.aborted ? "its turn, " : ""}${r.killed} helper${r.killed === 1 ? "" : "s"})` : ""}; its transcript is archived`,
  );
  return 0;
}

/** A close request for the page, written as fileTicketRequest writes a ticket one. */
export function fileControlRequest(paths, { rootKey, key, now }) {
  const reqs = readJson(paths.requests)?.requests;
  const r = {
    id: crypto.randomBytes(6).toString("hex"),
    op: "close",
    masterKey: canon(rootKey),
    slaveKey: canon(key),
    at: new Date(now).toISOString(),
  };
  const tmp = `${paths.requests}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify({ requests: [...(Array.isArray(reqs) ? reqs : []), r] }, null, 2),
  );
  fs.renameSync(tmp, paths.requests);
  return r;
}

const localDay = (ms) => new Date(ms).toLocaleDateString("sv-SE");

/**
 * Each chat's tokens from one sessions.usage answer, as the page's ticketUsageOf counts them: days since..today, the
 * share of every claude-code chat's tokens, and the seat estimate (share x the seat's week in use).
 */
export function usageByKey(rows, { today, since, seatWeek }) {
  const sums = (Array.isArray(rows) ? rows : []).flatMap((r) => {
    const key = typeof r?.key === "string" ? canon(r.key) : "";
    if (!key) {
      return [];
    }
    let day = 0;
    let week = 0;
    for (const d of r.usage?.dailyBreakdown ?? []) {
      const t = Number(d?.tokens) || 0;
      if (typeof d?.date !== "string" || d.date < since || d.date > today) {
        continue;
      }
      week += t;
      if (d.date === today) {
        day += t;
      }
    }
    return [{ key, today: day, week, claude: r.modelProvider === "claude-code" }];
  });
  const total = sums.reduce((n, x) => n + (x.claude ? x.week : 0), 0);
  return new Map(
    sums.map((x) => {
      const share = x.claude && total > 0 ? x.week / total : null;
      const seat = share !== null && seatWeek !== null ? Math.round(share * seatWeek) : null;
      return [x.key, { today: x.today, week: x.week, share, seat }];
    }),
  );
}

const tok = (n) => {
  if (n < 1000) {
    return String(Math.round(n));
  }
  const [d, u] = n >= 1e9 ? [1e9, "B"] : n >= 1e6 ? [1e6, "M"] : [1e3, "k"];
  const v = n / d;
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10}${u}`;
};

async function cmdUsage(ctx, me, area, flags, deps) {
  const tickets = ticketsOf(ctx, me);
  let week = null;
  try {
    const b = await deps.gw.call("budget.usage", {}, 60_000);
    week = b?.claude?.limits?.seven_day ?? null;
  } catch (e) {
    deps.err(`no seat reading (${e.message}); shares only`);
  }
  const now = deps.now();
  const resets = typeof week?.resets_at === "string" ? Date.parse(week.resets_at) : NaN;
  const since = localDay(Number.isFinite(resets) ? resets - 7 * 86_400_000 : now - 6 * 86_400_000);
  const today = localDay(now);
  const seatWeek =
    typeof week?.utilization === "number" && Number.isFinite(week.utilization)
      ? Math.round(week.utilization)
      : null;
  let res;
  try {
    res = await deps.gw.call(
      "sessions.usage",
      { startDate: since, endDate: today, limit: 2000 },
      180_000,
    );
  } catch (e) {
    deps.err(`the gateway did not give the usage: ${e.message}`);
    return 4;
  }
  const by = usageByKey(res?.sessions, { today, since, seatWeek });
  const rows = tickets
    .map((t) => ({
      key: t.key,
      title: t.title ?? null,
      ...(by.get(t.key) ?? { today: 0, week: 0, share: null, seat: null }),
    }))
    .toSorted((a, b) => b.week - a.week);
  if (flags.json) {
    deps.out(JSON.stringify({ area, since, today, seatWeek, tickets: rows }, null, 2));
    return 0;
  }
  const areaShare = rows.reduce((n, r) => n + (r.share ?? 0), 0);
  deps.out(
    `tokens of the area ${area.name}'s tickets since ${since} (the Claude week; ${seatWeek === null ? "seat reading unknown" : `the seat's week is ${seatWeek} % used`}); together ${Math.round(areaShare * 100)} % of every Claude chat's tokens`,
  );
  for (const r of rows) {
    const share = r.share === null ? "not Claude" : `${Math.round(r.share * 100)} %`;
    const seat = r.seat === null ? "" : ` | ≈${r.seat} % of the seat`;
    deps.out(
      `${r.key} | ${r.title ?? "(untitled)"} | today ${tok(r.today)} | week ${tok(r.week)} | ${share}${seat}`,
    );
  }
  return 0;
}

export async function main(argv, deps) {
  const p = parseArgs(argv);
  const { cmd, args = [], flags } = p ?? {};
  // `rearm` needs no caller (the plugin runs it at gateway start), so it answers before the root checks.
  if (p && cmd === "rearm") {
    const only =
      needFlagsSet(flags).length === 0 && !flags.json && !flags.noWake && !flags.thinking;
    if (args.length > 0 || !only || flags.model || flags.paid || flags.yes) {
      deps.err(USAGE);
      return 1;
    }
    const lines = (deps.rearmWakes ?? rearmWakes)({
      env: deps.env,
      now: deps.now(),
      dryRun: flags.dryRun,
      ...(deps.run ? { run: deps.run } : {}),
    });
    for (const line of lines) {
      deps.out(line);
    }
    if (lines.length === 0) {
      deps.out("no wake records");
    }
    return 0;
  }
  if (p && flags.dryRun) {
    deps.err(USAGE);
    return 1;
  }
  const ok =
    p &&
    (cmd === "need"
      ? needUsageOk(args, flags)
      : cmd === "card"
        ? cardUsageOk(args, flags)
        : cmd === "report"
          ? reportUsageOk(args, flags)
          : needFlagsSet(flags).every(
              (k) =>
                (cmd === "send" &&
                  ["ask", "card", "cardNew", "icon", "step", "again"].includes(k)) ||
                (cmd === "delegate" && ["ask", "card", "cardNew", "icon"].includes(k)) ||
                (cmd === "sweep" && k === "all") ||
                (cmd === "wake" && k === "task") ||
                (cmd === "model" && k === "idle"),
            ) &&
            ((cmd === "plan" &&
              args.length === 1 &&
              !flags.model &&
              !flags.thinking &&
              !flags.paid &&
              !flags.noWake) ||
              (cmd === "sweep" && args.length === 0) ||
              (cmd === "wake" &&
                args.length === 0 &&
                !flags.json &&
                !flags.noWake &&
                !flags.thinking &&
                !flags.model) ||
              (cmd === "list" && args.length === 0) ||
              (CONTROL_CMDS.has(cmd) && controlUsageOk(cmd, args, flags)) ||
              (cmd === "open" && args.length === 1 && args[0].trim()) ||
              (cmd === "delegate" &&
                args.length === 2 &&
                args[0].trim() &&
                flags.ask !== null &&
                sendBoardOk(flags)) ||
              (cmd === "send" && args.length === 2 && sendBoardOk(flags)) ||
              (cmd === "read" &&
                (args.length === 1 || (args.length === 2 && /^[1-9]\d*$/.test(args[1]))))));
  // FORK 2026-12-16: `card step … --again` takes his new words, `send … --again` does not (--ask carries them),
  // so the card form typed on send left one positional too many and printed the whole 2 KB usage.
  if (!ok && p && cmd === "send" && flags.again !== null && args.length === 3) {
    deps.err(
      `usage: on send, --again takes no words: put his words in --ask; the extra "${args[2]}" was not sent`,
    );
    return 1;
  }
  // FORK 2026-12-23: `card step <card> done --proof …` (the move typed as a word, no step id) printed the whole 2 KB
  // usage, and the butler spent a `card show` on the step id. Name the form and the card's open steps.
  if (
    !ok &&
    p &&
    cmd === "card" &&
    args[0] === "step" &&
    args.length === 3 &&
    STEP_MOVES.includes(args[2])
  ) {
    deps.err(moveWordLine(pathsFrom(deps.env), args[1], args[2]));
    return 1;
  }
  if (!ok) {
    deps.err(USAGE);
    return 1;
  }
  const paths = pathsFrom(deps.env);
  const me = canon(deps.env.TC_SESSION_KEY);
  const ctx = loadContext(paths);
  if (cmd === "wake") {
    return cmdWake(ctx, me, flags, deps);
  }
  if (cmd === "need" || cmd === "card") {
    const caller = callerOf(ctx, me);
    if (!caller) {
      deps.err(
        me
          ? `not a root or a ticket: ${me} is neither the root chat of an area nor one of its tickets (the area switch must be on and the area book must name the root), so it has no panel`
          : "not a root or a ticket: TC_SESSION_KEY is empty; run this from an area's root chat or one of its tickets",
      );
      return 2;
    }
    const a = ctx.book.areas.find((x) => isObj(x) && x.id === caller.areaId);
    const area = {
      id: caller.areaId,
      name: (typeof a?.name === "string" && a.name.trim()) || caller.areaId,
    };
    if (cmd === "card") {
      return cmdCard(paths, ctx, me, caller, area, args, flags, deps);
    }
    return cmdNeed(paths, ctx, me, caller, area, args[0], args.slice(1), flags, deps);
  }
  const areaId = me && ctx.book ? rootAreaOf(ctx.book, me) : null;
  if (!areaId) {
    deps.err(
      me
        ? `not a root: ${me} is not the root chat of any area (the area switch must be on and the area book must name it), so it has no tickets`
        : "not a root: TC_SESSION_KEY is empty; run this from an area's root chat",
    );
    return 2;
  }
  const a = ctx.book.areas.find((x) => isObj(x) && x.id === areaId);
  const area = { id: areaId, name: (typeof a?.name === "string" && a.name.trim()) || areaId };
  if (cmd === "plan") {
    try {
      const input = JSON.parse(fs.readFileSync(args[0], "utf8"));
      const live = await liveFields(deps.gw, []);
      if (live.why) {
        throw new Error(`cannot plan against current ticket state: ${live.why}`);
      }
      const now = deps.now();
      const jobs = await runningJobs(deps, now);
      const tickets = ticketsOf(ctx, me)
        .filter((ticket) => !chatDeleted(ticket, live))
        .map((ticket) => {
          const row = live.byKey.get(ticket.key);
          return {
            key: ticket.key,
            title: shownName(ticket, row),
            updatedAt: row?.run?.lastActiveAt ?? row?.updatedAt,
            busy: jobs.has(ticket.key) ? true : isBusy(row),
          };
        });
      deps.out(JSON.stringify(planCoordination(input, tickets, now), null, 2));
      return 0;
    } catch (error) {
      deps.err(`plan: ${error.message}`);
      return 4;
    }
  }
  if (cmd === "sweep") {
    return cmdSweep(paths, ctx, me, area, deps, flags.all);
  }
  if (cmd === "report") {
    return cmdReport(paths, me, args[0], args.slice(1), flags, deps);
  }
  if (cmd === "list") {
    return cmdList(ctx, me, area, flags, deps);
  }
  if (cmd === "open") {
    return cmdOpen(paths, me, area, args[0].trim(), flags, deps);
  }
  // FORK 2026-12-15: the mega-chat's hand-over for a new subject in ONE call, open then send. A root on Astra 6.3
  // spent 81-307 s and 10-29 tool calls per ask before handing anything over; the contract now makes this its
  // first call. The send reads the brief before the chat is made, so a missing file opens nothing.
  if (cmd === "delegate") {
    let brief = "";
    try {
      brief = fs.readFileSync(args[1], "utf8");
    } catch (e) {
      deps.err(`cannot read the brief ${args[1]} (${e.code ?? e.message}); no ticket was opened`);
      return 1;
    }
    if (!brief.trim()) {
      deps.err(`the brief ${args[1]} is empty; no ticket was opened`);
      return 1;
    }
    const prior = briefSentElsewhere(paths, {
      rootKey: me,
      key: null,
      message: brief,
      now: deps.now(),
    });
    if (prior) {
      deps.err(briefElsewhereLine(ctx, me, prior, "no ticket was opened"));
      return 1;
    }
    let opened = "";
    const code = await cmdOpen(paths, me, area, args[0].trim(), flags, {
      ...deps,
      out: (line) => {
        opened = line;
        deps.out(line);
      },
    });
    if (code !== 0) {
      return code;
    }
    return cmdSend(paths, me, area, canon(opened), args[1], flags, deps);
  }
  if (cmd === "usage") {
    return cmdUsage(ctx, me, area, flags, deps);
  }
  if (cmd === "model" && flags.idle) {
    return cmdModelIdle(ctx, me, area, args[0], { ...deps, flags });
  }
  const key = ticketKeyOf(ctx, args[0], me);
  if (CONTROL_CMDS.has(cmd)) {
    if (!isTicketOf(ctx, key, me)) {
      deps.err(
        `${canon(key)} is not a ticket of the area ${area.name}: nothing was changed (\`list\` names them)`,
      );
      return 2;
    }
    return cmdControl(paths, me, cmd, canon(key), args[1], { ...deps, flags });
  }
  if (cmd === "send") {
    return cmdSend(paths, me, area, key, args[1], flags, deps);
  }
  return cmdRead(paths, ctx, me, area, key, Number(args[1] ?? 1), deps);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const gw = lazyGateway(process.env);
  let code = 1;
  try {
    code = await main(process.argv.slice(2), {
      env: process.env,
      gw,
      armWake: (o) => armWake({ ...o, env: process.env }),
      disarmWake: (unit) => disarmWake(unit),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      seatRoom: () =>
        readSeatRoom(
          process.env.OPENCLAW_SEAT_ROOM_SCRIPT ||
            path.join(os.homedir(), ".openclaw", "workspace", "scripts", "claude-seat-vault.py"),
        ),
      minionJobs: () => minionJobChats(minionHubOf(process.env, os.homedir())),
      longjobRoot:
        process.env.OPENCLAW_LONGJOB_ROOT ||
        path.join(os.homedir(), ".openclaw", "canvas", "documents"),
      longjobScript:
        process.env.OPENCLAW_LONGJOB_SCRIPT ||
        path.join(os.homedir(), ".claude", "skills", "longjob", "scripts", "longjob.mjs"),
    });
  } catch (e) {
    console.error(`openclaw-ticket: ${e?.message ?? e}`);
  }
  await gw.close();
  process.exit(code);
}
