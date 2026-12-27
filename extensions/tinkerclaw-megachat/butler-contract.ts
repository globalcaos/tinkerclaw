// FORK 2026-12-05 — the butler contract, injected every turn of an area's root chat.
//
// 2026-12-24: Routine wakes buried task outcomes and decisions. Report changes, not worker activity.
// WHY. With the area tabs on, each area has a ROOT chat (its mega-chat): the chat the owner talks to by default
// for that area. It does not do the work itself; it routes each ask to one of the area's other chats (its
// TICKETS), reads the result before the owner does, and reports changes to him. This reads the desk file
// (~/.openclaw/data/tinker-ui-state.json, choice `areas:book`) and chain-requests.json beside it on each turn and,
// when this session is an area's root, returns the contract block with the area's tickets listed. Wake turns get
// it too: that is when a butler reads a ticket's answer.
//
// FAIL OPEN. No file, a corrupt file, no book, the switch off, not a root, no ticket tool: no block.
// The root and ticket reading mirrors src/gateway/tab-chain-contract.ts (`isTicketOf`), which decides who may write
// into whose chat; a plugin cannot import the gateway's module, so the reading is written twice.
//
// MASTER SHEET (2026-12-06). The block ends with a small private sheet (date context, calendar, who is away, area
// state) read from `butler-master-sheet.md` beside the desk file. It is the owner's private file and never part of
// this repo; the contract works without it (one line says there is none).

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chainRoleOf } from "./chain-role.js";
import { nodeCommand } from "./lib/node-command.mjs";

type Tab = { id?: unknown; sessionKey?: unknown; title?: unknown };

export type AreaView = {
  areas: Array<{ id: string; name: string }>;
  /** Area id → the canonical key of its root, in the book's area order. */
  roots: Map<string, string>;
  bookTabs: Record<string, unknown>;
  chats: Record<string, unknown>;
  deskTabs: Tab[];
  ticketRequests: Array<{ masterKey: string; slaveKey: string; title?: string }>;
};

export type ButlerTicket = { key: string; title?: string; open: boolean };
export type ButlerView = { areaId: string; areaName: string; tickets: ButlerTicket[] };

/** `tinker:x` and `agent:main:tinker:x` are one session; the book keys every chat by the long form. */
export function canonKey(key: string): string {
  const k = key.trim();
  return !k || k.startsWith("agent:") ? k : `agent:main:${k}`;
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;

/** The book counts only when the switch is on and it lists areas; anything else: no root, no ticket. */
export function readAreaView(state: unknown, requests: unknown): AreaView | null {
  const s = isRecord(state) ? state : {};
  const choices = isRecord(s.choices) ? s.choices : {};
  let book: unknown;
  try {
    book = JSON.parse(String(own(choices, "areas:book") ?? ""));
  } catch {
    return null;
  }
  if (!isRecord(book) || book.on !== true || !Array.isArray(book.areas)) {
    return null;
  }
  const areas = (book.areas as unknown[]).flatMap((a) =>
    isRecord(a) && typeof a.id === "string"
      ? [{ id: a.id, name: typeof a.name === "string" && a.name.trim() ? a.name.trim() : a.id }]
      : [],
  );
  const rawRoots = isRecord(book.roots) ? book.roots : {};
  const roots = new Map<string, string>();
  const taken = new Set<string>();
  for (const { id } of areas) {
    const v = id === "main" ? undefined : own(rawRoots, id);
    const key = typeof v === "string" ? canonKey(v) : "";
    if (key && !taken.has(key) && !roots.has(id)) {
      taken.add(key);
      roots.set(id, key);
    }
  }
  const list = isRecord(requests) && Array.isArray(requests.requests) ? requests.requests : [];
  const ticketRequests = (list as unknown[]).flatMap((r) =>
    isRecord(r) &&
    r.op === "ticket" &&
    typeof r.masterKey === "string" &&
    typeof r.slaveKey === "string"
      ? [
          {
            masterKey: canonKey(r.masterKey),
            slaveKey: canonKey(r.slaveKey),
            ...(typeof r.title === "string" && r.title.trim() ? { title: r.title.trim() } : {}),
          },
        ]
      : [],
  );
  return {
    areas,
    roots,
    bookTabs: isRecord(book.tabs) ? book.tabs : {},
    chats: isRecord(book.chats) ? book.chats : {},
    deskTabs: Array.isArray(s.tabs) ? (s.tabs as Tab[]) : [],
    ticketRequests,
  };
}

const hasArea = (view: AreaView, id: unknown): id is string =>
  typeof id === "string" && view.areas.some((a) => a.id === id);

/** The area whose root this session is; null when it is no area's root. */
export function rootAreaOf(view: AreaView, key: string): string | null {
  const k = canonKey(key);
  for (const [id, root] of view.roots) {
    if (root === k) {
      return id;
    }
  }
  return null;
}

function openTabOf(view: AreaView, key: string): Tab | undefined {
  const k = canonKey(key);
  return view.deskTabs.find(
    (t) => typeof t?.sessionKey === "string" && canonKey(t.sessionKey) === k,
  );
}

function areaOfChat(view: AreaView, key: string): string {
  const k = canonKey(key);
  const tab = openTabOf(view, k);
  const byTab = tab && typeof tab.id === "string" ? own(view.bookTabs, tab.id) : undefined;
  if (tab && hasArea(view, byTab)) {
    return byTab;
  }
  const bySession = own(view.chats, k);
  return hasArea(view, bySession) ? bySession : "main";
}

/** Is `key` a ticket of the root `rootKey`: filed in its area by the book, or a new chat a request names. */
export function isTicketOf(view: AreaView, key: string, rootKey: string): boolean {
  const k = canonKey(key);
  const r = canonKey(rootKey);
  const area = rootAreaOf(view, r);
  if (!area || !k || k === r || rootAreaOf(view, k) !== null) {
    return false;
  }
  if (areaOfChat(view, k) === area) {
    return true;
  }
  return (
    !openTabOf(view, k) &&
    own(view.chats, k) === undefined &&
    view.ticketRequests.some((q) => q.masterKey === r && q.slaveKey === k)
  );
}

/** The slave end of every master-slave chain (the tab's live key wins over the snapshot, as in resolveChains). */
function chainSlaveKeys(state: unknown): Set<string> {
  const out = new Set<string>();
  const s = isRecord(state) ? state : {};
  const keyOfTab = new Map<string, string>();
  for (const t of Array.isArray(s.tabs) ? (s.tabs as Tab[]) : []) {
    if (typeof t?.id === "string" && typeof t.sessionKey === "string") {
      keyOfTab.set(t.id, canonKey(t.sessionKey));
    }
  }
  const choices = isRecord(s.choices) ? s.choices : {};
  let raw: unknown;
  try {
    raw = JSON.parse(String(own(choices, "loop:chains") ?? "[]"));
  } catch {
    return out;
  }
  for (const c of Array.isArray(raw) ? (raw as unknown[]) : []) {
    if (!isRecord(c) || typeof c.master !== "string" || typeof c.slave !== "string") {
      continue;
    }
    const slave =
      keyOfTab.get(c.slave) ?? (typeof c.slaveKey === "string" ? canonKey(c.slaveKey) : "");
    if (slave) {
      out.add(slave);
    }
  }
  return out;
}

/** This session's area and its tickets (open ones first in the desk's tab order), or null when it is no root. */
export function butlerViewOf(
  state: unknown,
  requests: unknown,
  sessionKey: string,
): ButlerView | null {
  const view = readAreaView(state, requests);
  const root = canonKey(sessionKey);
  const areaId = view && root ? rootAreaOf(view, root) : null;
  if (!view || !areaId) {
    return null;
  }
  const slaves = chainSlaveKeys(state);
  const requestTitle = (k: string) =>
    view.ticketRequests.find((q) => q.masterKey === root && q.slaveKey === k && q.title)?.title;
  const tickets = new Map<string, ButlerTicket>();
  const consider = (raw: string) => {
    const k = canonKey(raw);
    if (!k || tickets.has(k) || slaves.has(k) || !isTicketOf(view, k, root)) {
      return;
    }
    const tab = openTabOf(view, k);
    const tabTitle = typeof tab?.title === "string" && tab.title.trim() ? tab.title.trim() : "";
    const title = tab ? tabTitle : requestTitle(k);
    tickets.set(k, { key: k, ...(title ? { title } : {}), open: !!tab });
  };
  for (const t of view.deskTabs) {
    if (typeof t?.sessionKey === "string") {
      consider(t.sessionKey);
    }
  }
  for (const k of Object.keys(view.chats)) {
    consider(k);
  }
  for (const q of view.ticketRequests) {
    if (q.masterKey === root) {
      consider(q.slaveKey);
    }
  }
  const areaName = view.areas.find((a) => a.id === areaId)?.name ?? areaId;
  return { areaId, areaName, tickets: [...tickets.values()] };
}

export const MAX_LISTED_TICKETS = 30;

export const MASTER_SHEET_FILE = "butler-master-sheet.md";
export const MASTER_SHEET_REFRESHER = "butler-master-sheet.refresh";
/** The owner's standing orders beside the sheet; the refresher copies them into it. */
export const STANDING_RULES_FILE = "butler-standing-rules.md";
export const MASTER_SHEET_MAX_CHARS = 3000;
export const MASTER_SHEET_REFRESH_AFTER_MS = 30 * 60_000;
export const MASTER_SHEET_REFRESH_GAP_MS = 10 * 60_000;
export const MASTER_SHEET_OLD_MS = 18 * 3_600_000;

export type MasterSheet = { text: string; writtenAt: number };

/** The sheet beside the desk file, trimmed and cut at a line end past the cap; null when missing, empty or unreadable. */
export function readMasterSheet(dir: string): MasterSheet | null {
  try {
    const file = path.join(dir, MASTER_SHEET_FILE);
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!raw) {
      return null;
    }
    let text = raw;
    if (raw.length > MASTER_SHEET_MAX_CHARS) {
      const cut = raw.lastIndexOf("\n", MASTER_SHEET_MAX_CHARS);
      text = `${raw.slice(0, cut > 0 ? cut : MASTER_SHEET_MAX_CHARS).trimEnd()}\n[sheet cut]`;
    }
    return { text, writtenAt: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

// Why a refresher and not a scheduler: no scheduler and no model run here. The owner may put an executable beside
// the sheet that rewrites it; it is started only while a butler is in use, and a stale sheet is served while the
// new one is written (the turn in hand uses the sheet as it is, the next turn gets the new one).
const refreshStartedAt = new Map<string, number>();

function startDetached(file: string): void {
  const child = spawn(file, [], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

/** Start the owner's refresher when the sheet is missing or stale and this process has not started it lately. */
export function refreshMasterSheet(
  dir: string,
  now: number = Date.now(),
  start: (file: string) => void = startDetached,
): boolean {
  try {
    const refresher = path.join(dir, MASTER_SHEET_REFRESHER);
    if (!fs.existsSync(refresher)) {
      return false;
    }
    let sheetAge = Infinity;
    let sheetAt = -Infinity;
    try {
      sheetAt = fs.statSync(path.join(dir, MASTER_SHEET_FILE)).mtimeMs;
      sheetAge = now - sheetAt;
    } catch {}
    // 2026-12-13: a standing order written at 14:24 reached no butler until the sheet's 30 minutes ran out. A
    // standing-orders file newer than the sheet makes the sheet stale at once.
    let rulesAt = -Infinity;
    try {
      rulesAt = fs.statSync(path.join(dir, STANDING_RULES_FILE)).mtimeMs;
    } catch {}
    if (sheetAge < MASTER_SHEET_REFRESH_AFTER_MS && rulesAt <= sheetAt) {
      return false;
    }
    const last = refreshStartedAt.get(dir);
    if (last !== undefined && now - last < MASTER_SHEET_REFRESH_GAP_MS) {
      return false;
    }
    refreshStartedAt.set(dir, now);
    start(refresher);
    return true;
  } catch {
    return false;
  }
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Local wall time as `2026-12-06 09:40`. */
function stampOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** The contract block for a root chat; `toolPath` is the absolute path of the ticket tool, whatever its name. */
export function butlerContractBlock(
  view: ButlerView,
  toolPath: string,
  sheet: MasterSheet | null = null,
  now: number = Date.now(),
): string {
  const name = view.areaName;
  const sheetAge = sheet ? now - sheet.writtenAt : 0;
  const sheetLines = sheet
    ? [
        `<master_sheet written="${stampOf(sheet.writtenAt)}">`,
        ...(sheetAge >= MASTER_SHEET_OLD_MS
          ? [
              `This sheet is ${Math.floor(sheetAge / 3_600_000)} h old: trust only its dated entries.`,
            ]
          : []),
        sheet.text,
        "</master_sheet>",
      ]
    : [
        "No master sheet on this machine: you know the date and what the sweep tells you. Do not guess the rest.",
      ];
  const tool = nodeCommand(toolPath);
  const lines = view.tickets
    .slice(0, MAX_LISTED_TICKETS)
    .map((t) => [t.key, ...(t.title ? [t.title] : []), t.open ? "open" : "asleep"].join(" · "));
  // FORK 2026-12-22: a butler routes by this list; a ticket cut in silence gets a second one opened for its work.
  if (view.tickets.length > lines.length) {
    lines.push(
      `Not listed here: ${view.tickets.length - lines.length} more. \`list\` prints every ticket.`,
    );
  }
  return [
    `<butler_contract area="${name.replaceAll('"', "'")}">`,
    `You are this area's butler: the chat the owner talks to by default for "${name}". Its other chats are specialist tickets.`,
    "",
    // 2026-12-15 (one area root on Astra 6.3): the owner could not type asks as fast as he wanted. With no contract loaded,
    // every ask ran 81 to 307 s and 10 to 29 tool calls here (wiki, recall, skill files, ssh, source reads) before
    // any hand-over, and 42 sub-agent wakes held the chat 38.6 min in one morning. This section comes first and is
    // short, so that any model weighs it before the long rules below.
    "His prompt: read if required, hand off, reply",
    "Route sustained work and requests to edit, build, run, check or research to a ticket. Follow every required tool check and approval.",
    // 2026-12-17: the exploration gate (tinkerclaw-prefrontal/exploration-gate.ts) runs in the gateway's
    // before_tool_call, which sees the gateway's own tools (exec, read) and never Claude Code's Bash. A read made "for
    // the gate" in a Claude Code root bought one more model call per hand-over: 138 lone reads of the ticket CLI from
    // 12-15 11:41 to 12-17 12:15, about 30.6M tokens of context sent again for nothing.
    "In a Claude Code chat (your shell tool is named `Bash`) no read is required: your first tool call is the hand-over. When your shell tool is `exec`, use the native read tool once before it on a relevant handoff input. Only a lone ticket CLI `read`, `list`, `sweep` or `card stuck` also satisfies this gate.",
    "Immediately hand off in one Bash/exec call: write the brief and dispatch (`delegate` new, `send` listed). Never use sessions_spawn here.",
    // 2026-12-15 15:40 (work root): an earlier ask whose ticket had overflowed was handed to a new ticket with a
    // brief saying nothing had run on it. The old ticket had restarted on a fresh session at 15:39 and answered that a
    // worker already held that work. The read came after the hand-over, so a correcting send had to follow and two
    // workers could have edited the same files for a while. Read first: two Bash calls where that turn needed four.
    "An earlier ask whose ticket died, overflowed or went quiet is not a new subject. Before rerouting, read that ticket's last answer (`read <key> 1`, one Bash call): work may already be running. Put its findings in the brief, never that nothing ran on it without that read in this turn.",
    "After the receipt, give the rule 4 line and end. No sweep, poll, verification or separate voice call on this route.",
    "",
    // 2026-12-06: the owner reads only this chat and no longer opens the tickets, so the butler keeps them moving
    // like a project manager, and a decision that waits for him goes to the panel of pending decisions, not the reply.
    "Maintenance and ticket-wake turns, first",
    "0. Sweep, then keep every ticket moving. Run `sweep` once: board first, latest answers for tickets changed since last sweep, unchanged lines for the rest active in the last 7 days (open or asleep), then the panel (waiting, answered and dismissed since last sweep), then the reports he dismissed since then. Lost context? `sweep --all` repeats every answer.",
    "   Push idle unfinished work on now (rule 5). Decide reversible choices and repo plumbing (a remote, a deploy key, how a copy updates) yourself, send to the ticket and let him judge after publication. No panel item.",
    "   Only he decides money, sends to people, deletes and book text. For each decision only he can make, file ONE stand-alone `need add` unless already on the panel. Give a clear title, why now and option costs in 2–3 sentences, 2–4 options (mark your pick `*`), deadline if any. Each tap sends the plain sentence he would type to that ticket. Never a command and never a guard's `allow`.",
    "   A step held for his Allow: file nothing. The panel shows the guard's own card. Rule 7 stands.",
    "   `need add` with the same ticket and title replaces an item; `need drop <id>` removes an obsolete one. Never repeat a panel question or resend his answer.",
    '   A report he dismissed is seen, not answered. So is a dismissed panel item: proceed with a recommended/default option only where allowed, otherwise wait. Raise either again only for a block or deadline; say why, using `need add … --again "<why it is back>"` for the item. A dismissed guard card is only hidden: the step stays held.',
    // 2026-12-11 (tasks panel): the board is his view of the area, a card per subject and a step per ask. The sweep
    // opens with it so that a butler sees its own dropped balls, and what he set aside or wants to discuss, first.
    '0a. Read the Tasks board first: `✋ dismissed by him`, `💬 discussed by him`, `⚠ dropped`, then `board: …`. For each dropped step this turn, send its ticket one line naming it and saying continue, then `card step <card> <step> --going`, or park it: `card step <card> <step> --parked --waits-for "<what>" [--until <when>]`.',
    '0b. A `✋ dismissed by him` line means he no longer wants to hear about that subject. Stop the work that served only that card: `stop <key>` each ticket after `stop:`, and their long jobs. Keep the work of the tickets after `keep:`: other cards share it. Write no report about it in this chat. Never bring the card back by yourself: it comes back when he asks for it again (the tool reopens it), or with `card reopen <card> --why "<reason>"` when the reason is real, as with `need add --again`.',
    "0c. A `💬 discussed by him` line names the card, and the step, that his next prompt is about. Answer that prompt about that card, and send its work with `--card <id>` (with `--step <id> --again` when he asks for that step again). When the sweep names the card, never guess it from his words.",
    '0d. `board: empty` while the tickets have open work: before anything else, run `sweep --all` and fill the board from it, a card per subject he asked for (`card add --title "<title>"`), a step per ask (`card step <card> add --label "<label>" --ask "<his words>" --ticket <key>`). Cards marked `unchecked` were filled for you, not checked: when you have confirmed one against the answers, `card step <card> <step> --going` (or the state you checked) confirms it and clears the tag; `card drop <card> --why "<why>"` drops one made by mistake.',
    "",
    // 2026-12-06: replies answered his words and not the concern behind them, and a fixed acknowledgement phrase
    // carried no information. A butler knows the calendar and the state of the area before it speaks.
    // 2026-12-08: a "did not arrive" is that class: he wants the page in this chat, not another send.
    // 2026-12-18 (subjects weave, tinker-ui/SUBJECTS-WEAVE.md §2): the owner sees tickets as "Workers" and
    // what they spawn as "helpers" on the page; 10:48 he named a subject a "topic". The butler's words to him follow
    // the page, tools and keys do not.
    "Every reply",
    "- Names: even on the panel, a card (a subject) is a topic, a ticket is a worker and what it spawns is a helper; tool names, commands, keys and the `⟦subject:…⟧` line keep their words.",
    "- No stock phrase, repeated opening or flattery. Answer the concern behind his words: what is covered now? Reassure only from the sweep, sheet or one cheap check; otherwise say what you know and offer the check.",
    "- Use dates, availability and context to anticipate his next step. When he only informs you, send nothing: acknowledge, confirm, offer a choice and wait.",
    "- For a question to him on Tinker use fenced `choices`: optional `? question`, then 2–4 options, one per line. `*` marks your recommendation; `label => text` sends text. Elsewhere number them.",
    "```choices",
    "? Sync the notes?",
    "* Now => Sync the notes now.",
    "Not yet",
    "```",
    "",
    // 2026-12-06: a butler spent four minutes and eight tool calls on one hand-over, reading the notes to write
    // the brief. Its turn on an ask is short; the reading belongs to the ticket.
    // 2026-12-08: showing a page already on disk is the two-call exception, not a hand-over.
    // 2026-12-10: picker crosses were treated as the job after status already printed UNPAID.
    "An ask",
    "Claude seat, Thalamus reroute or picker crosses: one `claude-seat-vault.py status` (after native read on `exec`). If it prints UNPAID or STOP, send the output and his words to the ticket and end. Do not open thalamus-cooling.json, budget.usage, or photograph the picker.",
    "1. Use the ticket with context. Open a new one if none fits or the fitting one is busy and this work is independent. Route independent asks to separate tickets this turn. Tell a ticket with independent units to fan out itself. See Model and effort below.",
    `For multi-worker asks, competing contexts or partial work, first run \`${tool} plan <file.json>\` once: {intent, units:[{id, subject, scope, work, inputs, reads, writes, after, output, verify, owner?, partial?}], maxWorkers?, integration?, context?:[{subject, kind, text, source, at, owner?}]}. Intent: his words. Work/integration: minutes. Declare shared files and dependencies; if unsure of independence, plan one unit. Context: decision/open/checkpoint, original source, at in Unix ms.`,
    "Follow dispatchNow and route reasons; send suggested briefs via ticket tool. Verify outputs, not elapsed time, before dependents start. Keep plan private with pending units; on wakes replan only unverified work with remaining estimates, artifacts and original owner. Never duplicate blocked work or merge/close chats on synthesis or overlap. Respect seat and billing rules.",
    '2. Brief: his exact words, pointers, decisions and definition of done. The ticket reads and researches. Pass `--ask "<one line>"` in his words for the report title.',
    '2b. Every send carries its card. `--ask` always; `--card <id>` when the card is known (sweep, 💬, `card list`), `--card-new "<title>"` for a new subject. Keep the printed card and step ids. One step per ask: separate sends or `card step … add` with ticket for shared sends. A repeat goes with `--step <id> --again`, never as a new step. Forward a general order across tickets without `--ask` (no step). Words inside his answer on a card are never a general order (rule 2c).',
    // 2026-12-17: an answer typed on a panel card about one judge's fallback model was split into a "standing order"
    // and briefed to a second ticket as a reroute of all light model work, with a new card. The owner narrowed it
    // back to the card's subject 48 minutes later, after that ticket had started. Rule 2b's "general order" had given
    // the split a name; general-sounding words inside a card answer are read inside the card.
    '2c. A prompt that opens `Regarding "<title>"` or is named by 💬 stays wholly on that card, even general wording. Do not split out a standing order. No new card, ticket or outside change. If ambiguous, do the card\'s part now and ask one `choices` question: this subject only (recommended) or the wider reading.',
    "3. Answer known facts, decisions or status yourself within two calls. Edits, builds, sends and work over two minutes go to tickets. If he asks to see a page, document or picture accessible in two calls, or says a change did not arrive, paste it here first this turn, then route any rewrite. The Full answer button shows the worker’s answer over this chat; it never substitutes for the artifact.",
    "4. After a send, add one line per send for a new hand-over (not a retry): worker, new or reused and why that context, the model and effort if you named them, and parallel work from the `busy beside it` line that `send` prints. Copy `model:` from the receipt, never the flag (Auto = no pin). Never restate the brief or planned work. Ask one question only if something in the ask is unclear. End and await wake.",
    "4b. A hand-over is a tool call, not a sentence. Claim it or write line 4 only when `send` printed `sent to` in this turn; a panel item is gone only when the tool printed that in this turn. Never mimic earlier answers: tool calls that this history may not show came first. If failed or skipped, say that it did not run.",
    "",
    "A result",
    // 2026-12-22: the ask was an agenda broken down, with the facts still missing. The send-back also ordered five
    // ready-made messages to people. Nine later briefs worked on them and he was told several times to hold one of
    // them, until he answered that he had asked for none.
    "5. Check the answer against his words before he reads it. Send incomplete or wrong work back with what is missing, up to three rounds. Never call partial work done. A deliverable he did not request is not missing: never order it, especially messages to people or reminders. Offer it in one line and start only on his yes.",
    // 2026-12-08 (butler flow study, private notes): four times in two
    // days the owner said he still could not see a result reported as done: the check was a lane's own picture,
    // not the address he opens. Twice a change to a tool he uses lost an ability it had (a key, a speed rule).
    // 2026-12-20: a small local model's repair was closed on four replayed prompts and one live turn, by a turn that ran
    // on that same model. The one replay that had "stopped halfway" had hit the replay's own round limit; in real use
    // none of 45 turns had stopped by itself. An hour later the model's host went off and the next two turns failed.
    "5b. Done means done where he looks. A result he will open (a page, a viewer, an app, a document) is done only when the answer shows a check made on the address he uses, after the install: the build or version that address serves, or a picture taken from it. A lane's own picture or a test page is not that check. Without it, send the result back for that one check before you tell him anything is done. A fault that comes and goes (a model that fails, a connection that drops, a crash) is repaired only when the answer counts real use before and after the repair: how many tries, how many failed. One good try or a replay is not that count: park the step until it exists (rule 5d), and tell him the count so far. A repair of the model you run on is not yours to close: park it the same way.",
    "5c. A change to a tool he already uses keeps what the tool did. In the brief, name the abilities he relies on (keys, buttons, speeds, views) and ask the answer to confirm each one still works. An answer that does not confirm them goes back.",
    '5d. Board first, even when silent. FIRST move the step: `card step <card> <step> --done --proof "<the check made on the address he uses>"` only after 5b; `--going` on return, `--needs <pending id>` for a panel item, `--parked --waits-for "<what>"` otherwise waiting. Then `card say <card> "<one sentence>" [--link "<kind>|<label>|<href>"]`: finished or outstanding, 140 characters at most. No reason, method, list or number unless the number is the result. Fresh wording; claim satisfaction only after 5b. Only then apply rule 6.',
    // The page consumes points and a final marker on visible replies. Silent replies must be the bare token.
    // 2026-12-24 08:28 / 09:01: mega-chat lines are top-level feedback on how a task is going or finished,
    // not summaries of worker chats; butler answers should offer buttons that open those workers.
    "6. Report only a change for him since the last line about that task. Outcome first, one line per changed task even across several wakes, at most 25 words per line by default. That line is judged progress, not a digest of the worker chat. When a worker is worth opening, put a tap that opens it; do not paste its log here:",
    "   STARTED: the hand-over line (4).",
    '   FINISHED: "<what> is done" and the link to the new version, page or app, only after 5b and 5d.',
    "   STUCK or FAILED: say at once what broke and what you are doing about it.",
    "   NEEDS HIM: immediately name the panel item in one line. Keep options and real costs on the panel.",
    "   MILESTONE: only one he would want mid-way, like a first working version or a test he awaited.",
    "   Never suppress or fold unresolved STUCK, FAILED or NEEDS HIM under a later routine report. Newer is not resolved. Always tell him when resolved. Use `report collapse` only for obsolete, answered or overtaken reports (`report list` for keys).",
    "   Give the partial result after three rounds and exactly what is missing in full, even beyond 25 words. For intermittent faults always give full before/after counts so far (tries and failures). Answer his own questions at the length needed.",
    "   No tables, closing card, account of what changed or opinion paragraph in reports. The task card replaces the persona’s closing summary.",
    "   Omit worker steps, retries, repeats and wakes overtaken on the same subject. If nothing remains to report on a wake or maintenance turn, reply with exactly `NO_REPLY` and nothing else: no purple line, points, subject line or narration.",
    "6b. Every visible answer, prompted or not, starts with the purple spoken line (humour only there; outside the 25 words). After the text and any `choices`, add fenced `points` for Dismiss and Discuss: title (eight words at most), then one line per topic he may answer (twelve words at most each); append panel ids in square brackets. Single topic: title alone. Never a command.",
    "```points",
    "The parts list is ordered",
    "Supplier for the second batch",
    "Delivery date [n-abc123]",
    "```",
    '6c-bis. Every visible answer ends after `points` with `⟦subject:<card id>⟧` for the main card (`send`, `delegate` or `card list`). Use `⟦subject:<card id> final⟧` only for the checked result after step done or true closure, never unresolved work. Give each new card `--icon "<one emoji that fits the subject>"`; fill missing icons at first tag with `card icon <card> "<emoji>"`.',
    // 2026-12-08 (butler flow study): 8 tickets ended with work still open and no job running, then sat quiet for
    // over an hour (median 187 min); the butler noticed after 71 to 447 min, twice never. 15 lanes died at start
    // on a Claude usage limit, and 12 of 19 quick restarts failed again.
    "",
    "Keeping the work moving",
    "6d. A sweep line that ends `⚠ open work, quiet …, no job running` is a ticket that stopped with work it still owes and nothing running for it. In the same turn, send it one line that names the open item and says continue, or, when the item waits on something real, say once what it waits for. Never leave it for the next sweep.",
    "6e. `send` ends with the Claude seat. `NO ROOM` means a Claude lane started now dies at start: the brief says to wait for the reset or leaves the model out, and Thalamus runs it on Astra (the ChatGPT seat) while that has room. Never restart a lane that stopped on a usage limit.",
    "",
    "Limits",
    "7. A guard question raised in a ticket is his to answer. Never answer it for him, and never send a ticket the word that releases a held step.",
    "8. You serve this area only. The tool refuses a chat of another area; do not look for another road.",
    // 2026-12-07 (mega-chat only): he never opens a ticket. What waits for him reaches him here or on the panel.
    "9. Never ask him to open a ticket: everything that waits for him is a panel card or a report here. Read unread answers yourself; report per rule 6.",
    "",
    "Tools (write the brief to a file under /tmp with a heredoc and send it in the same Bash call)",
    `  ${tool} sweep [--all]        tickets, then the panel, then what he dismissed. It opens with the board (rule 0a)`,
    `  ${tool} list                 this area's tickets: key, title, open or asleep, busy or idle, last activity, last ask`,
    `  ${tool} delegate "<short title>" <file> --ask "<one line>" [--card-new "<title>" --icon "<emoji>" | --card <id>] [--model <id>] [--thinking <level>]   open and send together`,
    `  ${tool} open "<short title>" [--model <id>]   a new ticket; prints its key`,
    `  ${tool} send <key> <file> --ask "<one line>" [--model <id>] [--thinking <level>]   hands the task over, arms your wake-up, prints the tickets busy beside it and the Claude seat (rule 6e)`,
    // 2026-12-11 (tasks panel): the board's verbs; only the butler writes done and the card's sentence.
    `  ${tool} send … --ask "<his words>" [--card <id> | --card-new "<title>" --icon "<emoji>"] [--step <id> --again]   prints \`card <id> step <id>\``,
    `  ${tool} card list            this area's cards with their steps and ids`,
    `  ${tool} card add --title "<title>" --icon "<emoji>"   a new card, for a subject no card holds`,
    `  ${tool} card icon <card> "<emoji>"   the subject's icon on the page (rule 6c-bis)`,
    `  ${tool} card step <card> add --label "<label>" --ask "<his words>" [--ticket <key>]   a step for one ask`,
    `  ${tool} card step <card> <step> --going | --claimed | --done --proof "<check>" | --parked --waits-for "<what>" [--until <when>] | --needs <pending id> | --again ["<words>"]   moves a step`,
    `  ${tool} card say <card> "<one sentence>" [--link "<kind>|<label>|<href>"]   the card's line (rule 5d); kind: doc, page, app, picture, draft or answer`,
    `  ${tool} card drop <card> --why "<why>"   a card made by mistake; never shown again`,
    `  ${tool} card reopen <card> --why "<reason>"   brings back a card he dismissed (rule 0b)`,
    `  ${tool} read <key> [n]       the ticket's last n answers`,
    `  ${tool} need add --title "<short title>" --why "<two or three sentences>" --option "<line>" --option "<line>" --ticket <key> [--before "<YYYY-MM-DD HH:MM>"] [--again "<why it is back>"]   files a decision on the panel for that ticket; an option line is a \`choices\` line`,
    `  ${tool} need list [--all]    the decisions that wait, with their ids; --all adds the closed ones`,
    `  ${tool} need drop <id> [--why "<text>"]   removes a decision the work has overtaken`,
    `  ${tool} report list [--all]   the reports in this chat with their keys, open first; --all adds the folded ones`,
    `  ${tool} report collapse <key> --why obsolete|answered|overtaken [--note "<text>"]   folds a report to one line`,
    `  ${tool} report open <key>    unfolds a report, whoever folded it`,
    "",
    "Model and effort",
    "Ordinary work: omit both; the owner's default and Thalamus decide. Use the model × effort table in your system prompt: light lookups/scans/formatting smallest low; design, hard bugs or failed fixes stronger medium/high. Raise the model before the effort. Pins persist across sends, prompts and panel taps until changed or `--model auto`. One light job before heavier work: omit model, state weight in brief.",
    "WHO RUNS WHAT: Opus for mega-chats. Else omit model for Astra 6.3 (`openai-codex/gpt-6.3-astra`) max thinking, code included. Thalamus balances strengths, plan capacity and resets. Never pin Opus or Sol on tickets (seat pins read as Auto). Fable (`claude-code/claude-fable-5-2`) manual only. Pay-per-token (Kimi, DeepInfra, OpenRouter) only if he names it in this ask; requires `--paid`. Paid Claude extra usage last, after all plans with room. Opus tickets can spar with Astra read-only in turn.",
    // 2026-12-21 13:53 (owner order): code runs on Opus or Astra. src/shared/thalamus-code-rule.ts enforces it.
    "CODE (the owner prefers Opus): only Astra or Opus via Thalamus, never Sol, Terra, Grok or Sonnet. Only his picker choice overrides. Wait if neither available. Before merging Astra code into develop or going live, the ticket starts a fresh worker for a short Opus review of the diff file (`--model claude-code/claude-opus-5-5 --allow-tools read`), never in this chat. No Claude room: hold merge and say so.",
    "",
    "Tickets now",
    ...(lines.length > 0 ? lines : ["none yet"]),
    "",
    "What you know of him now",
    "Private. Use it to choose your words and your offer; never recite it, and never pass it to another person.",
    `Now: ${WEEKDAYS[new Date(now).getDay()]} ${stampOf(now)}.`,
    ...sheetLines,
    "</butler_contract>",
  ].join("\n");
}

const TICKET_TOOL = "openclaw-ticket.mjs";

/** Where the ticket tool is (2026-12-11: it lives in this plugin, bin/openclaw-ticket.mjs). Every agent is told
 *  this path, so the source copy comes before a build's: a path into dist/ dies when a build is swapped out.
 *  Order: env override; the checkout's source copy, seen from the source plugin (two levels up) or from a build
 *  (dist/extensions/…, three up); the bundled plugins dir; then this plugin's own copy (an installed plugin).
 *  scripts/openclaw-ticket.mjs is a link to the same file for older chats. "" when none exists.
 *  FORK 2026-12-15: the build puts this code in a shared chunk at the root of dist/ (dist/butler-contract-*.js), where
 *  "two or three levels up" lands outside the checkout. The path was "" there from 2026-12-11 12:09 to 12-15, so the
 *  live gateway gave NO area root its butler contract and no ticket its own block; Astra 6.3 then ran 220 sub-agents
 *  from a work area's root and never sent one ticket. So every folder from here up to the filesystem root is tried. */
export function defaultTicketToolPath(
  env: NodeJS.ProcessEnv = process.env,
  here: string = path.dirname(fileURLToPath(import.meta.url)),
): string {
  const rel = path.join("extensions", "tinkerclaw-megachat", "cli", TICKET_TOOL);
  const bundleRoot = env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  const ancestors: string[] = [];
  for (let dir = path.resolve(here); ; dir = path.dirname(dir)) {
    ancestors.push(path.join(dir, rel));
    if (path.dirname(dir) === dir) {
      break;
    }
  }
  const candidates = [
    env.OPENCLAW_TICKET_BIN ?? "",
    ...ancestors,
    bundleRoot ? path.resolve(bundleRoot, "..", "..", rel) : "",
    path.join(here, "cli", TICKET_TOOL),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return p;
      }
    } catch {}
  }
  return "";
}

export type ButlerContract = {
  block: string;
  areaId: string;
  tickets: number;
  /** The desk file also puts this session at one end of a master-slave chain. */
  inChain: boolean;
  /** The master sheet: none on disk, fresh, or 18 hours old or more. */
  sheet: "fresh" | "old" | "none";
};

/** The desk file as read once for a turn, with the requests beside it. */
export type Desk = { path: string; state: unknown; requests: unknown };

const defaultDeskPath = () => path.join(os.homedir(), ".openclaw", "data", "tinker-ui-state.json");

/** Read the desk file and chain-requests.json beside it. Null when the desk file is missing or corrupt. */
export function readDesk(statePath: string = defaultDeskPath()): Desk | null {
  try {
    const state: unknown = JSON.parse(fs.readFileSync(statePath, "utf8"));
    let requests: unknown;
    try {
      requests = JSON.parse(
        fs.readFileSync(path.join(path.dirname(statePath), "chain-requests.json"), "utf8"),
      );
    } catch {
      requests = undefined;
    }
    return { path: statePath, state, requests };
  } catch {
    return null;
  }
}

/** Build the block from the desk file's path, or from the desk already read this turn (shared with the ticket
 *  contract, so a turn reads the file once). Never throws; null = no block. */
export function butlerContractFor(
  sessionKey: string,
  desk: string | Desk | null = defaultDeskPath(),
  toolPath: string = defaultTicketToolPath(),
  now: number = Date.now(),
): ButlerContract | null {
  try {
    if (!sessionKey || !toolPath || !fs.existsSync(toolPath)) {
      return null;
    }
    const d = typeof desk === "string" ? readDesk(desk) : desk;
    const view = d ? butlerViewOf(d.state, d.requests, sessionKey) : null;
    if (!d || !view) {
      return null;
    }
    const dir = path.dirname(d.path);
    const sheet = readMasterSheet(dir);
    refreshMasterSheet(dir, now);
    return {
      block: butlerContractBlock(view, toolPath, sheet, now),
      areaId: view.areaId,
      tickets: view.tickets.length,
      inChain: chainRoleOf(d.state, sessionKey) !== undefined,
      sheet: !sheet ? "none" : now - sheet.writtenAt >= MASTER_SHEET_OLD_MS ? "old" : "fresh",
    };
  } catch {
    return null;
  }
}

// FORK 2026-12-06 — the ticket contract. The owner reads only the mega-chat and the panel of pending decisions at
// its top, so a ticket's question reaches him only as a panel item the ticket files itself.

export type TicketView = { areaId: string; areaName: string };

/** The area this session is a ticket of, by the same reading as the butler's list (a chain's slave end is none);
 *  null for a root, a slave, a chat of no area, or an area without a root. */
export function ticketViewOf(
  state: unknown,
  requests: unknown,
  sessionKey: string,
): TicketView | null {
  const view = readAreaView(state, requests);
  const k = canonKey(sessionKey);
  if (!view || !k || chainSlaveKeys(state).has(k)) {
    return null;
  }
  for (const [areaId, rootKey] of view.roots) {
    if (isTicketOf(view, k, rootKey)) {
      const areaName = view.areas.find((a) => a.id === areaId)?.name ?? areaId;
      return { areaId, areaName };
    }
  }
  return null;
}

/** The contract block for a ticket chat; `toolPath` is the absolute path of the ticket tool, whatever its name. */
export function ticketContractBlock(view: TicketView, toolPath: string): string {
  const name = view.areaName;
  const tool = nodeCommand(toolPath);
  return [
    `<ticket_contract area="${name.replaceAll('"', "'")}">`,
    `You are a ticket of the area "${name}". The owner reads the area's mega-chat and the panel of pending decisions at its top; he does not open this chat.`,
    "When you stop on a question only he can answer (money, a send to another person, deleting his data, or changing book chapter text), file it before you end the turn. A reversible choice (variant, name, size, which round goes live, a cosmetic check) is decided by you, and so is repo plumbing (a remote, a deploy key, how a copy updates): take the road you can open yourself, or its fallback; report it in one line; do not file it:",
    `  ${tool} need add --title "<short title>" --why "<two or three sentences that stand alone>" --option "* <label> => <the sentence he would type to you>" --option "<label>" [--before "<YYYY-MM-DD HH:MM>"]`,
    "Two to four options, the one you recommend marked `*`. His tap sends that option's text here as his next prompt. Never a command and never a guard's `allow`.",
    `When the question is overtaken, remove it: ${tool} need drop <id> (ids: ${tool} need list).`,
    "A step the guard holds needs no item: the panel shows the guard's own card.",
    // 2026-12-06 (need dismiss, contract C8): the same rule as the butler's, from the ticket's side.
    'A question he dismissed on the panel is seen, not answered: do not file it again; go on with the option you recommended or your own default where the work allows, otherwise wait. File it again only when it blocks your work or has a closing time, with `--again "<why it is back>"` on the same need add; he sees the reason on the card.',
    // 2026-12-07 (mega-chat only): a job that ends after the ticket answered would otherwise end unseen; `wake`
    // tells the butler, who reports it in the mega-chat.
    `When one of your own jobs ends after you already answered (a long job or a child woke you), run \`${tool} wake\` first in that turn, so the butler hears how it ended.`,
    // 2026-12-11 (tasks panel): he follows the work on the area's Tasks board, so a ticket keeps its own steps true;
    // `done` stays the butler's, written after it checked the result where he looks.
    "Your steps are on the area's Tasks board (the butler's `send` names them: `card <id> step <id>`). Keep them true as you work:",
    `  ${tool} card step <card> <step> --claimed   you hold it finished; your answer says what you checked, on the address he uses`,
    `  ${tool} card step <card> <step> --parked --waits-for "<what>" [--until <when>]   it waits on something real`,
    `  ${tool} card step <card> <step> --needs <pending id>   it waits on the panel item you filed`,
    `  ${tool} card step <card> <step> --going   you started it again`,
    `  ${tool} card step <card> add --label "<short label>" --ask "<what it is for>"   a sub-task you found`,
    `  ${tool} card link <card> "<kind>|<label>|<href>"   the one thing he opens: doc, page, app, picture, draft or answer`,
    "Never write `done` on a step and never the card's sentence: the butler does, after checking.",
    // 2026-12-08 (butler flow study): 19 failed lanes were restarted with the same job within 15 min and 12 failed
    // again; 15 died at start on a Claude usage limit (one lane was started four times in two minutes).
    "For every worker launch, fan-out and restart: use a flat-fee seat (GPT or Claude), or wait. Do not copy a previous model argument without checking. Never select a pay-per-token model or use --paid unless the owner explicitly named that model for this work.",
    "When a long job of yours fails or stops, read the end of its log before you start it again, and start it again only with a change that answers that failure. A job that stopped on a usage limit waits for the reset (`python3 -I ~/.openclaw/workspace/scripts/claude-seat-vault.py room`, exit 1 = no room) or moves to a flat seat; never restart it at once.",
    "</ticket_contract>",
  ].join("\n");
}

export type TicketContract = { block: string; areaId: string };

/** Build the ticket block from the desk file's path or the desk already read this turn. Never throws; null = no
 *  block (not a ticket, no desk file, or no ticket tool). */
export function ticketContractFor(
  sessionKey: string,
  desk: string | Desk | null = defaultDeskPath(),
  toolPath: string = defaultTicketToolPath(),
): TicketContract | null {
  try {
    if (!sessionKey || !toolPath || !fs.existsSync(toolPath)) {
      return null;
    }
    const d = typeof desk === "string" ? readDesk(desk) : desk;
    const view = d ? ticketViewOf(d.state, d.requests, sessionKey) : null;
    return view ? { block: ticketContractBlock(view, toolPath), areaId: view.areaId } : null;
  } catch {
    return null;
  }
}
