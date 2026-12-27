// FORK 2026-12-05 (mega-chat phase 2, bible §5.88 decisions 1, 6 and 7; tinker-ui.md §5.8BF): the TICKETS RAIL.
//
// With the area switch on, a column between the chat and the right panel lists the open chats of the area on screen
// as ticket cards, sorted into four groups: Needs you, Working, Idle, Asleep. A card says what the chat is about and
// what it does now; a click puts that chat on screen (no top tab). A chained slave has no card of its own: its master's
// card carries it (no chains are drawn).
//
// Pure: no DOM, no storage, no clock, no gateway. app.ts gathers each chat's facts (run state, unread mark, the
// guard's open holds, the session row, the plan, the lines read from its history) and binds the clicks.
//
// FORK 2026-12-05 (tinker-ui.md §5.8BH): JOB TICKETS. Every job a chat of the area set running (a child run, a long
// job, a background task: the page's job census) is a card too, set in under the chats, and an ended one stays as a
// card (job-tickets.ts remembers it): failed in Needs you, done in a "Done" group. The time a card is given (`now`)
// is the only clock here, and its words are whole minutes so the list does not change on every poll.
//
// FORK 2026-12-07 (mega-chat only; a ticket never needs opening): in an area with a
// butler (app.ts passes `cards` on every chat and `opts.butler` to railGroups), Needs you holds ONLY the tickets that
// have a card on the mega-chat's pending panel (a guard card: hold; any other: need), and each one points at its card
// (data-tk-card). An unread result is the butler's to read and report: it goes to "With the butler", and so does a
// failed job. The handle's badge then counts the panel's cards, so the number he sees is the number he can answer
// there. Areas without a butler keep the old rules. A working chat's icon and a running job's icon (not a stalled one)
// carry tk-ico--spin, the turning arrow, in every area.
//
// FORK 2026-12-18 (subjects weave, tinker-ui/SUBJECTS-WEAVE.md §2, §4, §5): the owner sees a ticket as a
// WORKER and a job card as a HELPER (code keeps "ticket"). A worker's card wears the badges of the subjects it served
// (the board's card steps whose ticket is this chat; a master's card counts its slave's too), at most three, then
// "+N". With a subject in focus (app.ts subjectFocusNow), the workers that served it are lit and every other card dims.
import { childTrailEntries } from "./child-trail.js";
import { stripInjectedFractalDoctrine } from "./fractal-prompt-strip.js";
import { readableJobLabel } from "./job-label.js";
import type { TrailEntry } from "./job-trail.js";
import { cutTitle, presentTurn } from "./projects-panel.js";
import {
  subjectBadgeHtml,
  subjectLook,
  subjectsOfWorker,
  type SubjectLook,
} from "./subject-groups.js";
import { detectAgentMessage, detectSystemNotice, stripRecallPack } from "./system-notice.js";

type Escape = (s: string) => string;
type KeyMatch = (a: string, b: string) => boolean;

/**
 * hold: the guard holds a step or asks (in a butler area: a guard card waits on the panel); need: a result not seen yet
 * (in a butler area: any other card waits on the panel); work: a turn or a job runs; butler: a result not seen yet that
 * the butler reads and reports (butler areas only); done: idle.
 */
export type TicketState = "hold" | "need" | "work" | "butler" | "done";

/** The hint of a card's "on the panel" chip (a butler area). */
export const CARDS_HINT = "Answer it on the panel at the top of the mega-chat";

/** A card's task line is cut here. */
export const TICKET_LINE_MAX = 110;
/** An asleep chip's name is cut here, so one chip never fills a row. */
export const ASLEEP_NAME_MAX = 24;
/** Rows of history read for a card: the latest reply, the last prompt and the step on, in one read. */
export const TICKET_HISTORY_LIMIT = 40;

/** The rail's width in its own column (the approved picture's 352 px). */
export const RAIL_WIDTH = 352;
/** Below this many px left for the chat, the rail lies over the chat instead of taking its own column. */
export const RAIL_CHAT_MIN = 560;

/**
 * Where the rail goes. off: the area switch is off (no rail, no handle). phone: the first block of the right drawer.
 * over: the chat column is too narrow to give up 352 px; the rail starts closed and opens over the chat. column: its
 * own column between the chat and the right panel.
 */
export function railPlacement(i: {
  on: boolean;
  phone: boolean;
  /** Width of the chat's grid column in px, before the rail takes its share. */
  columnWidth: number;
}): "off" | "phone" | "over" | "column" {
  if (!i.on) {
    return "off";
  }
  if (i.phone) {
    return "phone";
  }
  return i.columnWidth - RAIL_WIDTH < RAIL_CHAT_MIN ? "over" : "column";
}

/** What a card reads from the chat's history. */
export type TicketText = {
  /** First line of the latest reply. */
  reply: string;
  /** First line of the last prompt sent to the chat. */
  prompt: string;
  /** The step of the present turn: the newest tool call, else the newest narration. */
  step: string;
};

export type PlanMark = "done" | "doing" | "todo" | "error";

export type TicketChain =
  | {
      role: "master";
      /** The slave's state in words (projects-panel.ts slaveStateWords). */
      slaveWords: string;
      /** The guard's open holds in the slave, newest first. */
      slaveHolds: readonly string[];
      /** The pair's metal colour. */
      color: string;
      /** FORK 2026-12-08: the slave's session key and its stored model and effort, for its menus on this card. */
      slaveKey?: string;
      slavePins?: TicketPins | null;
    }
  | { role: "slave"; masterKey: string; masterTitle: string; color: string };

/** One open chat of the area, with what the page knows of it. */
export type TicketChat = {
  tabId: string;
  /** Session key; "" for a tab with no session yet. */
  key: string;
  /** The chat's icon, already safe HTML. */
  iconHtml: string;
  /** The chat's title words. */
  title: string;
  /** The chat on screen. */
  current: boolean;
  /** Its tab can close (Main cannot): the card carries Sleep. */
  closable: boolean;
  /** The guard's open holds and asks in this chat, newest first, each as its short human text. */
  holds: readonly string[];
  /** A result he has not seen. */
  unread: boolean;
  /** A turn runs (or is about to): the running model's colour. */
  run: { color: string } | null;
  /** A long job of this chat runs. share: its progress from 0 to 1 when the job record has one. */
  job: { label: string; share: number | null; color: string } | null;
  /** The model's short name and colour, as the page shows them. */
  model: { name: string; color: string } | null;
  /** Time since the chat last changed, in the session row's format, and what it measures. */
  age: { text: string; hint: string } | null;
  /** Share of the context window in use, 0 to 1; null without tokens and window. */
  ctx: number | null;
  /** The open plan's steps; null without one. */
  plan: readonly PlanMark[] | null;
  /** Lines read from history; null while not read yet. */
  text: TicketText | null;
  chain: TicketChain | null;
  /** FORK 2026-12-05 (lane root, §5.8BI): the card's Slave and Gantt switches; absent: the card carries Close alone. */
  controls?: TicketControls | null;
  /**
   * FORK 2026-12-07 (mega-chat only): the pending panel's open cards that name this chat. Given (an object or null)
   * ONLY in an area with a butler; undefined: no butler, the old rules. n: how many; guard: one of them is a guard card;
   * first: the panel entry id of the first (the panel's data-pending-id). null: no card for this chat.
   */
  cards?: { n: number; guard: boolean; first: string } | null;
  /** FORK 2026-12-08 (ticket controls): the stored model and effort, for the card's two menus; absent: no menus. */
  pins?: TicketPins | null;
  /** FORK 2026-12-08: the tokens this chat used (today, this Claude week) and its share; null: not read yet. */
  usage?: TicketUsage | null;
  /** FORK 2026-12-08: Delete was pressed once; the next press deletes. */
  armed?: boolean;
  /**
   * FORK 2026-12-22 (owner 12:47, a model icon with name, version and effort on each worker): the model and effort the
   * worker REALLY runs on (the live run, else its last run), never only the pin.
   * null: no run yet, the line says so. Absent: no line (a page that does not know).
   */
  runs?: RunsOn | null;
};

/**
 * What a worker or a helper runs on, in the page's own words: the model's logo (the picker's, safe HTML), its name with
 * the version (thinking-model-label.ts detailedModelLabel: Opus 5.5, GPT-6.3 Astra) and the effort word (effortLabel);
 * effort "" when nothing reported it. hint: where each fact came from, said on hover.
 */
export type RunsOn = {
  iconHtml: string;
  name: string;
  effort: string;
  hint: string;
  last?: boolean;
};

/**
 * The effort words: "effort High" for the turn running now or a stored pin, "last effort High" when it is the level
 * an earlier turn ran at (butler 16:25), "" when no run ever reported one: no words, never a guess.
 */
export function runsOnEffort(r: RunsOn): string {
  return r.effort ? `${r.last ? "last effort" : "effort"} ${r.effort}` : "";
}

/** The words of a "runs on" line: "Opus 5.5 · effort High", "Opus 5.5 · last effort Medium", "GPT-6.3 Astra". */
export function runsOnWords(r: RunsOn): string {
  const eff = runsOnEffort(r);
  return eff ? `${r.name} · ${eff}` : r.name;
}

/**
 * The effort a chat's last turn ran at, from the bridge's own record of that turn (effort-handshake.ts EffortRecord,
 * broadcast as a lifecycle event on run "<run>:effort"): the level the worker confirmed it applied, else the level the
 * bridge set for the turn (sent with it, or already in place). null: not such a record, or no level in it.
 */
export function effortOfBridgeRecord(
  runId: unknown,
  data: unknown,
): { level: string; confirmed: boolean } | null {
  if (
    typeof runId !== "string" ||
    !runId.endsWith(":effort") ||
    !data ||
    typeof data !== "object"
  ) {
    return null;
  }
  const d = data as { applied?: { effort?: unknown } | null; selected?: { level?: unknown } };
  const applied = d.applied?.effort;
  if (typeof applied === "string" && applied && applied !== "host-default") {
    return { level: applied, confirmed: true };
  }
  const level = d.selected?.level;
  if (typeof level === "string" && level && level !== "none") {
    return { level, confirmed: false };
  }
  return null;
}

/**
 * The model and effort of a run, from its effort stream (bridge stream.ts emitEffort, every 1.5 s while it thinks and
 * at its end; infra/effort-telemetry.ts for other runs): the effort the turn asked for, else its thinking level. "off"
 * counts only when a pin set it; otherwise it means no level was named (the host's own). null: nothing to show.
 */
export function effortOfStreamEvent(data: unknown): { level: string; model: string } | null {
  if (!data || typeof data !== "object") {
    return null;
  }
  const d = data as {
    effort?: unknown;
    thinkLevel?: unknown;
    thinkSource?: unknown;
    model?: unknown;
  };
  const model = typeof d.model === "string" ? d.model : "";
  if (typeof d.effort === "string" && d.effort) {
    return { level: d.effort, model };
  }
  const think = typeof d.thinkLevel === "string" ? d.thinkLevel : "";
  if (think && (think !== "off" || d.thinkSource === "pin")) {
    return { level: think, model };
  }
  return null;
}

/** The muted line under a worker's title: logo, name and version, effort. null: one plain "no model yet" line. */
export function runsOnHtml(r: RunsOn | null, esc: Escape): string {
  if (!r) {
    return `<div class="tk-runs tk-runs--none" data-hint="This worker has not run a turn the page knows of yet.">Model not known yet</div>`;
  }
  return (
    `<div class="tk-runs" data-hint="${esc(r.hint)}">` +
    `<span class="tk-runs-ico" aria-hidden="true">${r.iconHtml}</span>` +
    `<b class="tk-runs-name">${esc(r.name)}</b>` +
    (runsOnEffort(r) ? `<span class="tk-runs-eff">${esc(runsOnEffort(r))}</span>` : "") +
    `</div>`
  );
}

/** FORK 2026-12-22: a running helper's own stop, apart from the worker's Stop. */
export const HELPER_STOP_HINT = "Stop this helper only. The worker and its other helpers go on.";

/**
 * FORK 2026-12-08 (ticket controls: stop, model, effort, close, delete and token share from the mega-chat, owner's
 * request of that day). The models a card's menu offers.
 * The gateway's default model is not offered on its own: a patch to the default stores no pin (it clears the
 * override), so it IS Auto, and the menu says so in Auto's label rather than pretending to pin it.
 */
export const TICKET_MODELS: readonly { id: string; label: string }[] = [
  { id: "claude-code/claude-haiku-5-5", label: "Haiku" },
  { id: "claude-code/claude-sonnet-5-5", label: "Sonnet" },
  { id: "claude-code/claude-opus-5-5", label: "Opus" },
  { id: "claude-code/claude-fable-5-2", label: "Fable" },
];

const EFFORT_WORDS: Record<string, string> = {
  "": "Auto",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "xHigh",
  max: "Max",
};

/** What a ticket stores for its model and effort (the sessions.list row) and what its menus may offer. */
export type TicketPins = {
  /** The stored model override, bare or provider/model; null: Auto. */
  model: string | null;
  /** The gateway's default model (sessions.list defaults.model), bare; null: unknown. */
  defaultModel: string | null;
  /** The stored thinking level; null: Auto. */
  effort: string | null;
  /** The levels the ticket's model takes, "" (Auto) first. */
  efforts: readonly string[];
  /** FORK 2026-12-08: the model the chat last ran on, bare; the Auto option names it. Null: none yet. */
  ran?: string | null;
};

/** A chat's tokens: today, since the Claude week began, its share of all Claude tokens that week, its seat estimate. */
export type TicketUsage = {
  today: number;
  week: number;
  /** 0 to 1 of every claude-code chat's tokens this week; null: not a Claude chat. */
  share: number | null;
  /** Whole percent of the seat's week, share x the week in use; null without the seat's reading. */
  seat: number | null;
  /** The seat's week in use, whole percent, as the Budget panel reads it; null: unknown. */
  seatWeek: number | null;
  /** The first day counted, YYYY-MM-DD. */
  since: string;
};

const bareModel = (id: string) => (id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id);

/** The menu value a ticket's stored model shows: "" for Auto and for the default model, else the stored id. */
export function modelChoice(p: TicketPins): string {
  if (!p.model) {
    return "";
  }
  const bare = bareModel(p.model);
  if (p.defaultModel && bare === bareModel(p.defaultModel)) {
    return "";
  }
  return TICKET_MODELS.find((m) => bareModel(m.id) === bare)?.id ?? p.model;
}

/** 950, 12k, 3.4M, 1.2B. */
export function tokenWords(n: number): string {
  if (n < 1000) {
    return String(Math.round(n));
  }
  const [d, u] = n >= 1e9 ? [1e9, "B"] : n >= 1e6 ? [1e6, "M"] : [1e3, "k"];
  const v = n / d;
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10}${u}`;
}

/** One sessions.usage row, the fields read here. */
export type UsageRow = {
  key?: string;
  modelProvider?: string;
  usage?: { dailyBreakdown?: ReadonlyArray<{ date?: string; tokens?: number }> } | null;
};

/**
 * Each chat's tokens from one sessions.usage answer (days `since`..`today`, YYYY-MM-DD). The share is of every
 * claude-code chat's tokens since `since`; the seat estimate multiplies it by the seat's week in use (the Budget
 * panel's reading). Keys come back lower-case. Cache reads are tokens here, as sessions.usage counts them.
 */
export function ticketUsageOf(
  rows: readonly UsageRow[],
  i: { today: string; since: string; seatWeek: number | null },
): Map<string, TicketUsage> {
  const sums = rows.flatMap((r) => {
    const key = r.key?.trim().toLowerCase();
    if (!key) {
      return [];
    }
    let today = 0;
    let week = 0;
    for (const d of r.usage?.dailyBreakdown ?? []) {
      const t = Number(d.tokens) || 0;
      if (typeof d.date !== "string" || d.date < i.since || d.date > i.today) {
        continue;
      }
      week += t;
      if (d.date === i.today) {
        today += t;
      }
    }
    return [{ key, today, week, claude: r.modelProvider === "claude-code" }];
  });
  const total = sums.reduce((n, s) => n + (s.claude ? s.week : 0), 0);
  const out = new Map<string, TicketUsage>();
  for (const s of sums) {
    const share = s.claude && total > 0 ? s.week / total : null;
    out.set(s.key, {
      today: s.today,
      week: s.week,
      share,
      seat: share !== null && i.seatWeek !== null ? Math.round(share * i.seatWeek) : null,
      seatWeek: i.seatWeek,
      since: i.since,
    });
  }
  return out;
}

/** The two switches a chat's card carries next to Close and Rename (§5.8BI). */
export type TicketControls = {
  /** on: the chat is one end of a chain; off opens the slave picker. */
  slave: { on: boolean; hint: string };
  /** available: the chat has a chart; open: its chart is on screen; hint says why when it is not available. */
  gantt: { available: boolean; open: boolean; hint: string };
};

/** The hint of a Gantt switch with no chart (ticket-head.ts says the same). */
export const CARD_NO_PLAN = "No plan to chart yet";
/** The card's Close: what the head's ✕ and Sleep did. */
export const CARD_CLOSE_HINT = "Close the tab. The chat is kept; a click in Asleep wakes it.";
/** FORK 2026-12-08 (ticket controls): the hints of Stop, Delete and the Effort menu. */
export const CARD_STOP_HINT = "Stop this worker's turn and every helper it started.";
export const CARD_DELETE_HINT =
  "Delete this worker: press twice. A running turn is stopped first; the transcript stays in the archive.";
export const CARD_DELETE_ARMED_HINT =
  "Press again to delete this worker. It goes back in 5 seconds.";
export const CARD_EFFORT_HINT =
  "Effort. Auto: Thalamus sets it each turn. A level stays on this worker for every turn, the butler's too.";

/** The card's two switches from the chat's chain and chart (the head's bar reads the same facts). */
export function ticketControlsOf(i: {
  chain: { role: "master" } | { role: "slave"; masterTitle: string } | null;
  gantt: { available: boolean; open: boolean };
}): TicketControls {
  const slave =
    i.chain?.role === "master"
      ? { on: true, hint: "This chat drives a slave. Off releases the chain." }
      : i.chain?.role === "slave"
        ? { on: true, hint: `Slave of ${i.chain.masterTitle}. Off releases the chain.` }
        : { on: false, hint: "Pick a slave for this chat from the other workers of its area." };
  const gantt = i.gantt.available
    ? {
        available: true,
        open: i.gantt.open,
        hint: i.gantt.open ? "Back to the chat" : "Gantt chart of this chat's plan",
      }
    : { available: false, open: false, hint: CARD_NO_PLAN };
  return { slave, gantt };
}

export type AsleepChat = { key: string; title: string };

// FORK 2026-12-19 (a busy worker with no tab, tinker-ui.md §5.8BY): he usually keeps no ticket open, so a worker that
// runs, or whose helpers run, with no tab would sit in Asleep and its swarm would never show. It gets a card in Working
// instead. The card carries this tab id (no real tab has it): a click wakes the chat as an asleep chip does.
export const TABLESS_TAB_PREFIX = "chat:";

export function tablessTabId(key: string): string {
  return TABLESS_TAB_PREFIX + key;
}

/** The session key of a tab-less card's tab id; null for a real tab. */
export function tablessKeyOf(tabId: string): string | null {
  return tabId.startsWith(TABLESS_TAB_PREFIX)
    ? tabId.slice(TABLESS_TAB_PREFIX.length) || null
    : null;
}

/** The asleep chats that are busy leave Asleep for a card; the rest stay chips, in their order. */
export function splitBusyAsleep(
  asleep: readonly AsleepChat[],
  busy: (key: string) => boolean,
): { busy: AsleepChat[]; asleep: AsleepChat[] } {
  const out = { busy: [] as AsleepChat[], asleep: [] as AsleepChat[] };
  for (const a of asleep) {
    (busy(a.key) ? out.busy : out.asleep).push(a);
  }
  return out;
}

/** How recently a tab-less chat changed for the page to ask for its helpers, and how many it asks for at most. */
export const TABLESS_POLL_WITHIN_MS = 2 * 60 * 60 * 1000;
export const TABLESS_POLL_MAX = 12;

/**
 * The tab-less chats whose background helpers the page asks for: those changed in the last two hours, newest first,
 * twelve at most. A worker that only waits on its helpers has no turn running, so nothing else would show it busy.
 */
export function tablessPollKeys(
  chats: readonly { key: string; updatedAt: number }[],
  now: number,
): string[] {
  return chats
    .filter((c) => c.updatedAt > 0 && now - c.updatedAt <= TABLESS_POLL_WITHIN_MS)
    .toSorted((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, TABLESS_POLL_MAX)
    .map((c) => c.key);
}

export type TicketChip = {
  kind: "model" | "slave" | "slave-of" | "held" | "more" | "parent" | "cards" | "tokens";
  text: string;
  hint: string;
  /** The model's or the pair's colour. */
  color: string | null;
};

export type BarSegment = { mark: PlanMark | "job"; w: number };

export type Ticket = {
  chat: TicketChat;
  state: TicketState;
  /** "In its slave: " when the hold is in the chat's slave. */
  lead: string;
  /** Plain text; "" while the history is not read. */
  task: string;
  /** The live line (Working only), plain text. */
  live: string | null;
  liveColor: string | null;
  chips: TicketChip[];
  bar: BarSegment[] | null;
  /** Context in use, whole percent; null: no gauge. */
  gauge: number | null;
};

export type RailGroups = {
  needs: Ticket[];
  working: Ticket[];
  idle: Ticket[];
  asleep: AsleepChat[];
  /** Failed jobs, drawn in Needs you after its chats (§5.8BH). Empty in a butler area. */
  jobNeeds?: JobTicket[];
  /** A butler area: the unread results the butler reads and reports (state butler). */
  withButler?: Ticket[];
  /** A butler area: the failed jobs, drawn in With the butler after its chats. */
  jobButler?: JobTicket[];
  /** A butler area: how many cards the pending panel holds; the handle's badge says this number. */
  cardsTotal?: number;
  /** Running jobs, drawn in Working after its chats, oldest first. */
  jobWorking?: JobTicket[];
  /** Jobs that ended well, newest end first: the group "Done". */
  done?: JobTicket[];
  /**
   * FORK 2026-12-18 (helpers inside their worker): the jobs drawn inside a worker's card, by the card's tab id. Display
   * only: the jobs stay in the arrays above, so the badge, the counts and "clear" are unchanged; the groups skip them.
   */
  helpers?: Map<string, JobTicket[]>;
};

/** The short human text of an open hold or ask (amygdala-types.ts InterventionView). */
export function holdText(iv: { ask?: string; title?: string; sentence?: string }): string {
  return (iv.ask || iv.title || iv.sentence || "A step waits for you").trim();
}

/** The context gauge's whole percent, 0 to 100; null without a number. The opened ticket's subtitle says the same. */
export function gaugeOf(ctx: number | null): number | null {
  if (ctx === null || !Number.isFinite(ctx) || ctx < 0) {
    return null;
  }
  return Math.min(100, Math.round(ctx * 100));
}

function chipsOf(c: TicketChat, held: number): TicketChip[] {
  const chips: TicketChip[] = [];
  // With the Model menu on the card, the menu shows the model (one control per setting, owner 2026-12-08).
  // FORK 2026-12-22: nor when the card has its "runs on" line (logo, name, version, effort).
  if (c.model && !(c.pins && c.key) && c.runs === undefined) {
    chips.push({ kind: "model", text: c.model.name, hint: "Model", color: c.model.color });
  }
  if (c.chain?.role === "master") {
    chips.push({
      kind: "slave",
      text: "slave on",
      hint: `Slave: ${c.chain.slaveWords}`,
      color: c.chain.color,
    });
  } else if (c.chain?.role === "slave") {
    chips.push({
      kind: "slave-of",
      text: `slave of ${cutTitle(c.chain.masterTitle, 22)}`,
      hint: `Slave of ${c.chain.masterTitle}`,
      color: c.chain.color,
    });
  }
  if (c.usage && c.usage.week > 0) {
    const u = c.usage;
    const seat = u.seat !== null ? ` · ≈${u.seat}% seat` : "";
    const share =
      u.share !== null
        ? ` That is ${Math.round(u.share * 100)} % of every Claude chat's tokens this week${
            u.seat !== null && u.seatWeek !== null
              ? `, about ${u.seat} % of the seat's week (the week is ${u.seatWeek} % used)`
              : ""
          }.`
        : "";
    chips.push({
      kind: "tokens",
      text: `${tokenWords(u.today)} today · ${tokenWords(u.week)} wk${seat}`,
      hint: `Tokens: ${tokenWords(u.today)} today, ${tokenWords(u.week)} since ${u.since}, cache reads included.${share}`,
      color: null,
    });
  }
  if (held > 0) {
    chips.push({
      kind: "held",
      text: `✋ ${held} held`,
      hint: "The guard holds a step until you answer in the chat",
      color: null,
    });
  }
  return chips;
}

function planBar(plan: readonly PlanMark[] | null): BarSegment[] | null {
  return plan && plan.length > 0 ? plan.map((mark) => ({ mark, w: 1 })) : null;
}

/**
 * One card from one chat: its state by the first rule that matches, then its lines, chips, gauge and bar.
 * No butler (c.cards undefined): hold, unread result (need), working, idle. A butler area: a panel card (hold for a
 * guard card, need for any other), working, unread result (butler), idle. A guard hold he dismissed on the panel has no
 * card: the chat falls to the later rules and keeps its "✋ n held" chip.
 */
export function ticketOf(c: TicketChat): Ticket {
  const ownHolds = c.holds.length;
  const slaveHolds = c.chain?.role === "master" ? c.chain.slaveHolds.length : 0;
  const reply = c.text?.reply ?? "";
  const base = {
    chat: c,
    lead: "",
    live: null as string | null,
    liveColor: null as string | null,
    gauge: gaugeOf(c.ctx),
  };
  const working = (chips: TicketChip[]): Ticket => {
    const jobBar =
      c.job && c.job.share !== null
        ? [
            { mark: "job" as const, w: Math.round(c.job.share * 1000) },
            { mark: "todo" as const, w: 1000 - Math.round(c.job.share * 1000) },
          ].filter((s) => s.w > 0)
        : null;
    return {
      ...base,
      state: "work",
      task: c.text?.prompt || reply,
      live: c.run ? c.text?.step || "thinking" : (c.job?.label ?? null),
      liveColor: c.run ? c.run.color : (c.job?.color ?? null),
      chips,
      bar: jobBar ?? planBar(c.plan),
    };
  };
  if (c.cards !== undefined) {
    const held = ownHolds + slaveHolds;
    const chips = chipsOf(c, held);
    if (c.cards && c.cards.n > 0) {
      const guard = c.cards.guard;
      const inSlave = guard && held > 0 && ownHolds === 0 && c.chain?.role === "master";
      const holdLine =
        held === 0
          ? ""
          : inSlave && c.chain?.role === "master"
            ? c.chain.slaveHolds[0]
            : c.holds[0];
      chips.push({
        kind: "cards",
        text: c.cards.n > 1 ? `${c.cards.n} on the panel` : "on the panel",
        hint: CARDS_HINT,
        color: null,
      });
      return {
        ...base,
        state: guard ? "hold" : "need",
        lead: inSlave ? "In its slave: " : "",
        task: guard ? holdLine || reply : reply,
        chips,
        bar: planBar(c.plan),
      };
    }
    if (c.run || c.job) {
      return working(chips);
    }
    if (c.unread) {
      return { ...base, state: "butler", task: reply, chips, bar: planBar(c.plan) };
    }
    return { ...base, state: "done", task: reply, chips, bar: planBar(c.plan) };
  }
  if (ownHolds + slaveHolds > 0) {
    const inSlave = ownHolds === 0 && c.chain?.role === "master";
    return {
      ...base,
      state: "hold",
      lead: inSlave ? "In its slave: " : "",
      task: inSlave && c.chain?.role === "master" ? c.chain.slaveHolds[0] : c.holds[0],
      chips: chipsOf(c, ownHolds + slaveHolds),
      bar: planBar(c.plan),
    };
  }
  if (c.unread) {
    return { ...base, state: "need", task: reply, chips: chipsOf(c, 0), bar: planBar(c.plan) };
  }
  if (c.run || c.job) {
    return working(chipsOf(c, 0));
  }
  return { ...base, state: "done", task: reply, chips: chipsOf(c, 0), bar: planBar(c.plan) };
}

/**
 * The area's open chats (tab order) as cards in their groups, and its stored chats as Asleep. A slave whose master is
 * an open chat of this area has no card (its master's card carries it). Needs you: holds first, then the rest.
 * No butler: the rest are unread results, and failed jobs follow in Needs you. A butler area (opts.butler): Needs you
 * holds only the chats with a panel card (a guard card first); unread results and failed jobs go to With the butler
 * (withButler, jobButler; jobNeeds is empty), and cardsTotal is the panel's card count, which the badge says.
 */
export function railGroups(
  chats: readonly TicketChat[],
  asleep: readonly AsleepChat[],
  match: KeyMatch,
  /** The jobs of the area's chats (§5.8BH) and the time their cards are drawn at. */
  jobs?: { jobs: readonly TicketJob[]; now: number },
  /** butler: the area has a butler; cards: how many cards its pending panel holds. */
  opts?: { butler?: { cards: number } },
): RailGroups {
  const butler = opts?.butler;
  const shown = chats.filter(
    (c) =>
      c.chain?.role !== "slave" ||
      !chats.some(
        (m) => m !== c && !!m.key && match(m.key, (c.chain as { masterKey: string }).masterKey),
      ),
  );
  const tickets = shown.map(ticketOf);
  const groups: RailGroups = {
    needs: [
      ...tickets.filter((t) => t.state === "hold"),
      ...tickets.filter((t) => t.state === "need"),
    ],
    working: tickets.filter((t) => t.state === "work"),
    idle: tickets.filter((t) => t.state === "done"),
    asleep: asleep.slice(),
  };
  const withButler = tickets.filter((t) => t.state === "butler");
  if (butler || withButler.length > 0) {
    groups.withButler = withButler;
  }
  if (butler) {
    groups.cardsTotal = Math.max(0, butler.cards);
  }
  if (jobs) {
    const cards = jobs.jobs.map((j) => jobTicketOf(j, jobs.now));
    const newestEnd = (a: JobTicket, b: JobTicket) => (b.job.endedAt ?? 0) - (a.job.endedAt ?? 0);
    const failed = cards.filter((t) => t.state === "fail").toSorted(newestEnd);
    if (butler) {
      groups.jobNeeds = [];
      groups.jobButler = failed;
    } else {
      groups.jobNeeds = failed;
    }
    groups.jobWorking = cards
      .filter((t) => t.state === "work")
      .toSorted((a, b) => (a.job.startedAt ?? jobs.now) - (b.job.startedAt ?? jobs.now));
    groups.done = cards.filter((t) => t.state === "done" || t.state === "stop").toSorted(newestEnd);
    groups.helpers = helpersByCard(chats, shown, cards, match);
  }
  return groups;
}

const HELPER_ORDER: Record<JobTicketState, number> = { work: 0, fail: 1, stop: 2, done: 3 };

/**
 * Which worker's card each job sits in: the card of the chat that set it running, or, for a slave hidden behind its
 * master, the master's card. A job whose chat has no card on the rail (asleep, or the mega-chat itself) is in no card
 * and keeps its own. Inside a card: running first (oldest start), then failed, then done (newest end).
 */
function helpersByCard(
  chats: readonly TicketChat[],
  shown: readonly TicketChat[],
  cards: readonly JobTicket[],
  match: KeyMatch,
): Map<string, JobTicket[]> {
  const out = new Map<string, JobTicket[]>();
  const cardOf = (key: string): TicketChat | undefined => {
    const own = shown.find((c) => !!c.key && match(c.key, key));
    if (own) {
      return own;
    }
    const slave = chats.find((c) => !!c.key && match(c.key, key) && c.chain?.role === "slave");
    const master =
      slave?.chain?.role === "slave" ? (slave.chain as { masterKey: string }).masterKey : "";
    return master ? shown.find((c) => !!c.key && match(c.key, master)) : undefined;
  };
  for (const t of cards) {
    const key = t.job.parentKey;
    const chat = key ? cardOf(key) : undefined;
    if (!chat) {
      continue;
    }
    const list = out.get(chat.tabId) ?? [];
    list.push(t);
    out.set(chat.tabId, list);
  }
  for (const list of out.values()) {
    list.sort(
      (a, b) =>
        HELPER_ORDER[a.state] - HELPER_ORDER[b.state] ||
        (a.state === "work"
          ? (a.job.startedAt ?? 0) - (b.job.startedAt ?? 0)
          : (b.job.endedAt ?? 0) - (a.job.endedAt ?? 0)),
    );
  }
  return out;
}

/** The ids of every job drawn inside a card; the groups leave these out. */
export function nestedJobIds(g: RailGroups): Set<string> {
  return new Set([...(g.helpers?.values() ?? [])].flat().map((t) => t.job.id));
}

/** "8 helpers · 2 running · 5 done · 1 failed": the swarm line's words, states with none left out. */
export function swarmWords(list: readonly JobTicket[]): string {
  const n = (s: JobTicketState) => list.filter((t) => t.state === s).length;
  const parts = [`${list.length} helpers`];
  if (n("work")) parts.push(`${n("work")} running`);
  if (n("done")) parts.push(`${n("done")} done`);
  if (n("fail")) parts.push(`${n("fail")} failed`);
  if (n("stop")) parts.push(`${n("stop")} stopped`);
  return parts.join(" · ");
}

/** One helper as a mini row: its state, its icon and name, its time; × once it ended. Opens like a job card. */
function helperRowHtml(t: JobTicket, esc: Escape): string {
  const j = t.job;
  const time = t.time
    ? `<time class="tk-h-age" data-hint="${esc(t.time.hint)}">${esc(t.time.text)}</time>`
    : "";
  // FORK 2026-12-22 (the strip's per-row stop moves here): a running helper that can be stopped alone carries ■; an
  // ended one carries ×. A background task of the worker's own shell has no stop of its own: the worker's Stop ends it.
  const rm =
    t.state === "work"
      ? j.kind === "background"
        ? ""
        : `<button type="button" class="tk-h-stop" data-tk-hstop="${esc(j.id)}" aria-label="${esc(`Stop the helper ${j.label}`)}" data-hint="${esc(HELPER_STOP_HINT)}">■</button>`
      : `<button type="button" class="tk-rm tk-h-rm" data-tk-rm="${esc(j.id)}" aria-label="Remove this helper" data-hint="Remove this helper. The work stays in the chat.">×</button>`;
  // FORK 2026-12-22: a child says its model and effort, quieter than its worker's line (its logo is already its icon).
  const runs = j.runs
    ? `<span class="tk-h-runs" data-hint="${esc(j.runs.hint)}"><span data-no-translate>${esc(j.runs.name)}</span>${j.runs.effort ? ` · ${esc(runsOnEffort(j.runs))}` : ""}</span>`
    : j.kind !== "child" && j.models.length > 0
      ? `<span class="tk-h-runs" data-no-translate>${esc(j.models.map((m) => m.name).join(", "))}</span>`
      : "";
  return (
    `<div class="tk-h tk-jst-${t.state}${t.stalled ? " tk-stall" : ""}" role="button" tabindex="0" data-tk-job="${esc(j.id)}" data-tk-job-kind="${esc(j.kind)}" aria-label="${esc(`${j.label}, ${JOB_WORDS[t.state]}`)}" style="--tk-job:${esc(j.color)}">` +
    `${icoHtml(JOB_ICON[t.state], t.state === "work" && !t.stalled)}` +
    `<span class="tk-h-name" data-hint="${esc(t.live ? `${j.label} · ${t.live}` : j.label)}"><span class="tk-icon">${j.iconHtml}</span> ${esc(j.label)}</span>` +
    runs +
    time +
    rm +
    `</div>`
  );
}

/**
 * A worker's helpers inside its card: one helper is one mini row; a swarm is one line with its count, a button that
 * unfolds the rows (open: the tab ids unfolded). Empty: "".
 */
export function helpersHtml(
  tabId: string,
  list: readonly JobTicket[] | undefined,
  open: boolean,
  esc: Escape,
): string {
  if (!list || list.length === 0) {
    return "";
  }
  if (list.length === 1) {
    return `<div class="tk-helpers">${helperRowHtml(list[0], esc)}</div>`;
  }
  const working = list.some((t) => t.state === "work");
  const failed = list.some((t) => t.state === "fail");
  const cls = `tk-swarm${working ? " tk-swarm--work" : ""}${failed ? " tk-swarm--fail" : ""}`;
  return (
    `<div class="tk-helpers">` +
    `<button type="button" class="${cls}" data-tk-swarm="${esc(tabId)}" aria-expanded="${open ? "true" : "false"}" data-hint="${open ? "Fold the helpers" : "Show each helper"}">` +
    `<span class="tk-swarm-caret" aria-hidden="true">${open ? "▾" : "▸"}</span> 🧩 ${esc(swarmWords(list))}</button>` +
    (open ? list.map((t) => helperRowHtml(t, esc)).join("") : "") +
    `</div>`
  );
}

/** Open chats: the head's count words count chats only, never their jobs. */
export function openCount(g: RailGroups): number {
  return g.needs.length + g.working.length + (g.withButler?.length ?? 0) + g.idle.length;
}

function jobCount(g: RailGroups): number {
  return (
    (g.jobNeeds?.length ?? 0) +
    (g.jobWorking?.length ?? 0) +
    (g.jobButler?.length ?? 0) +
    (g.done?.length ?? 0)
  );
}

/** The head's words at the right: "3 open · 4 asleep". */
export function railCountWords(g: RailGroups): string {
  return `${openCount(g)} open · ${g.asleep.length} asleep`;
}

/**
 * The closed rail's handle badge: how many cards need him (failed jobs too), pink when one is held. null at zero. In a
 * butler area the number is the pending panel's card count (cardsTotal): the badge never counts what he cannot answer
 * on the panel.
 */
export function railBadge(g: RailGroups): { n: number; hold: boolean } | null {
  const n = g.cardsTotal !== undefined ? g.cardsTotal : g.needs.length + (g.jobNeeds?.length ?? 0);
  return n > 0 ? { n, hold: g.needs.some((t) => t.state === "hold") } : null;
}

/**
 * The asleep chips that fit in `rows` rows of `width` px, then a "+n" chip for the rest. `measure` gives a chip's
 * width for its words (padding and border included); chips wrap left to right with `gap` px between them.
 */
export function asleepCut(
  names: readonly string[],
  width: number,
  measure: (words: string) => number,
  rows = 2,
  gap = 5,
): { shown: number; more: number } {
  const fits = (words: string[]): boolean => {
    let row = 1;
    let x = 0;
    for (const w of words) {
      const cw = Math.min(measure(w), width);
      if (x > 0 && x + gap + cw > width) {
        row += 1;
        x = cw;
      } else {
        x += (x > 0 ? gap : 0) + cw;
      }
      if (row > rows) {
        return false;
      }
    }
    return true;
  };
  if (fits(names.slice())) {
    return { shown: names.length, more: 0 };
  }
  for (let k = names.length - 1; k >= 0; k--) {
    if (fits([...names.slice(0, k), `+${names.length - k}`])) {
      return { shown: k, more: names.length - k };
    }
  }
  return { shown: 0, more: names.length };
}

// ─── job tickets (FORK 2026-12-05, tinker-ui.md §5.8BH) ───

export type TicketJobKind = "child" | "agents" | "process" | "background";

/** One job of a chat of the area, running (the census) or ended (job-tickets.ts), with what the page knows of it. */
export type TicketJob = {
  id: string;
  kind: TicketJobKind;
  /** running, or ended with its verdict; unknown: ended, its result not read. */
  /** stopped: the owner stopped this helper with its own button (the page remembers which). */
  status: "running" | "done" | "failed" | "stopped" | "unknown";
  label: string;
  /** The icon its row under the thinking dots shows, already safe HTML. */
  iconHtml: string;
  /** The job's colour: a child's model glow, the process gold otherwise. */
  color: string;
  startedAt: number | null;
  endedAt: number | null;
  /** The row's amber words when it stalls (longjob-rows.ts longjobStallText), "" otherwise. */
  stall: string;
  /** A child's lines, read from its own session; null while not read, and for every other kind. */
  text: TicketText | null;
  /** The live words of a running long job: a process's progress, an agents job's "k/n done"; "" when none. */
  progress: string;
  /** A running process's percent when its record has a total (processPct); null otherwise. */
  pct: number | null;
  /** A running agents job: each agent, done (true) or to do. */
  agents: readonly boolean[] | null;
  /** The job's models, as the page names and colours them. */
  models: readonly { name: string; color: string }[];
  /** The title of the chat that set it running, when that chat is not the one on screen. */
  parent: string | null;
  /** FORK 2026-12-18 (helpers inside their worker): the session key of the chat that set it running. */
  parentKey?: string;
  /** FORK 2026-12-22: a child's model and effort, as a worker's card says them; absent for the other kinds. */
  runs?: RunsOn | null;
  /** Said on hover over its time; "" for none. */
  hint: string;
};

/** work: runs; fail: ended and failed (Needs you); done: ended well, or ended with no result read (Done). */
export type JobTicketState = "work" | "fail" | "stop" | "done";

export type JobTicket = {
  job: TicketJob;
  state: JobTicketState;
  /** The row's amber rule: a running job with no progress. */
  stalled: boolean;
  /** Plain text; "" for none (a job card never shows the "…" placeholder). */
  task: string;
  live: string | null;
  /** "23m", "took 23m"; null when the start is not known. */
  time: { text: string; hint: string } | null;
  chips: TicketChip[];
  bar: BarSegment[] | null;
};

/** Whole minutes: "<1m", "23m", "1h05m". A card says its time this way so its HTML changes once a minute at most. */
export function jobMinutes(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) {
    return "<1m";
  }
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function jobChips(j: TicketJob): TicketChip[] {
  const chips: TicketChip[] = j.models.slice(0, 2).map((m) => ({
    kind: "model" as const,
    text: m.name,
    hint: "Model",
    color: m.color,
  }));
  if (j.models.length > 2) {
    chips.push({
      kind: "more",
      text: `+${j.models.length - 2}`,
      hint: j.models
        .slice(2)
        .map((m) => m.name)
        .join(", "),
      color: null,
    });
  }
  if (j.parent) {
    chips.push({
      kind: "parent",
      text: `↳ ${cutTitle(j.parent, 22)}`,
      hint: `Set running by ${j.parent}`,
      color: null,
    });
  }
  return chips;
}

function jobBar(j: TicketJob): BarSegment[] | null {
  if (j.kind === "process" && j.pct !== null) {
    const w = Math.round(Math.max(0, Math.min(100, j.pct)) * 10);
    return [
      { mark: "job" as const, w },
      { mark: "todo" as const, w: 1000 - w },
    ].filter((s) => s.w > 0);
  }
  if (j.kind === "agents" && j.agents && j.agents.length > 0) {
    return j.agents.map((done) => ({ mark: done ? ("done" as const) : ("todo" as const), w: 1 }));
  }
  return null;
}

/** One job's card at `now`: its state, its lines, its time in whole minutes, its chips and bar. */
export function jobTicketOf(j: TicketJob, now: number): JobTicket {
  const running = j.status === "running";
  const state: JobTicketState = running
    ? "work"
    : j.status === "failed"
      ? "fail"
      : j.status === "stopped"
        ? "stop"
        : "done";
  const stalled = running && !!j.stall;
  let task = "";
  if (j.kind === "child") {
    task = running ? (j.text?.prompt ?? "") : j.text?.reply || "";
  }
  let live: string | null = null;
  if (running) {
    if (stalled) {
      live = j.stall;
    } else if (j.kind === "child") {
      live = j.text?.step || "thinking";
    } else if (j.kind === "process" || j.kind === "agents") {
      live = j.progress || null;
    }
  }
  let time: JobTicket["time"] = null;
  if (j.startedAt !== null) {
    if (running) {
      time = { text: jobMinutes(now - j.startedAt), hint: j.hint || "Running for" };
    } else if (j.endedAt !== null) {
      time = {
        text: `${state === "stop" ? "stopped after" : "took"} ${jobMinutes(j.endedAt - j.startedAt)}`,
        hint: j.hint || "How long it ran",
      };
    }
  }
  if (!time && j.hint) {
    time = { text: "ended", hint: j.hint };
  }
  return {
    job: { ...j, label: readableJobLabel(j.label, j.id) },
    state,
    stalled,
    task,
    live,
    time,
    chips: jobChips(j),
    bar: running ? jobBar(j) : null,
  };
}

// ─── lines from history ───

const SPEAKER_RE = /^(\*\*|__)[^*_\n]{1,40}?(?::\1|\1:)\s*/;

/** The first line of a text that carries words, with a leading bold speaker mark and the markdown marks taken off. */
export function plainFirstLine(text: string): string {
  let fenced = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line || /^[-*_=|]{3,}$/.test(line)) {
      continue;
    }
    const s = line
      .replace(SPEAKER_RE, "")
      .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__|~~|`+)/g, "")
      .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s.,;:!?)]|$)/g, "$1$2")
      .replace(/\s+/g, " ")
      .trim();
    if (s) {
      return s;
    }
  }
  return "";
}

type HistoryRow = { role?: unknown; content?: unknown };

function rowText(row: HistoryRow): string {
  const c = row.content;
  if (typeof c === "string") {
    return c;
  }
  if (!Array.isArray(c)) {
    return "";
  }
  return c
    .filter((b) => (b as { type?: unknown })?.type === "text")
    .map((b) => String((b as { text?: unknown }).text ?? ""))
    .join("\n");
}

const SENDER_MARK_RE = /^⟦[^⟧]{1,80}⟧\s*/;

/** A user row's words as he (or a master chat) wrote them; "" for the page's and the gateway's own injections. */
export function promptWords(raw: string): string {
  const text = stripInjectedFractalDoctrine(stripRecallPack(raw))
    .split("\n")
    .filter(
      (l, i, all) =>
        !(l.startsWith("System:") && all.slice(0, i).every((p) => p.startsWith("System:"))),
    )
    .join("\n")
    .trim();
  if (
    !text ||
    text.includes("# FRACTAL REFLECTION") ||
    text.startsWith("Base directory for this skill:") ||
    detectSystemNotice(text)
  ) {
    return "";
  }
  const agent = detectAgentMessage(text);
  return plainFirstLine((agent ? agent.headline : text).replace(SENDER_MARK_RE, ""));
}

/** The step of the present turn: the newest tool call (in `summarize`'s words), else the newest narration. */
export function presentStep(
  entries: readonly TrailEntry[],
  summarize: (name: string, input: unknown) => string,
): string {
  const turn = presentTurn(entries);
  for (let i = turn.length - 1; i >= 0; i--) {
    const e = turn[i];
    if (e.t === "tool") {
      return summarize(e.name ?? "tool", e.input ?? {});
    }
    if (e.t === "text" && e.text?.trim()) {
      return plainFirstLine(e.text);
    }
    if (e.t === "prompt") {
      return "";
    }
  }
  return "";
}

/** A card's three lines from one read of the chat's history (oldest row first). */
export function ticketText(
  rows: readonly unknown[],
  summarize: (name: string, input: unknown) => string,
): TicketText {
  let reply = "";
  let prompt = "";
  for (let i = rows.length - 1; i >= 0 && (!reply || !prompt); i--) {
    const row = rows[i] as HistoryRow | null;
    const role = String(row?.role ?? "").toLowerCase();
    if (!reply && role === "assistant") {
      reply = plainFirstLine(rowText(row!));
    } else if (!prompt && role === "user") {
      prompt = promptWords(rowText(row!));
    }
  }
  return {
    reply: cutTitle(reply, TICKET_LINE_MAX),
    prompt: cutTitle(prompt, TICKET_LINE_MAX),
    step: cutTitle(presentStep(childTrailEntries(rows), summarize), TICKET_LINE_MAX),
  };
}

// ─── HTML ───

const STATE_ICON: Record<TicketState, string> = {
  hold: "✋",
  need: "!",
  work: "↻",
  butler: "✉",
  done: "✓",
};
const STATE_WORDS: Record<TicketState, string> = {
  hold: "held by the guard",
  need: "result to review",
  work: "working",
  butler: "with the butler",
  done: "idle",
};

/**
 * A card's state icon. A working one turns (the turning arrow, the owner 2026-12-07): the class tk-ico--spin sits on a
 * wrapper around the .tk-ico, so the plain icon's markup stays as it was; CSS turns it only with motion allowed.
 */
function icoHtml(glyph: string, spin: boolean): string {
  const ico = `<span class="tk-ico" aria-hidden="true">${glyph}</span>`;
  return spin ? `<span class="tk-ico--spin" aria-hidden="true">${ico}</span>` : ico;
}

function chipHtml(c: TicketChip, esc: Escape): string {
  const style = c.color ? ` style="--tk-chip:${esc(c.color)}"` : "";
  return `<span class="tk-chip tk-chip--${c.kind}"${style} data-hint="${esc(c.hint)}">${esc(c.text)}</span>`;
}

function barHtml(bar: readonly BarSegment[] | null): string {
  if (!bar) {
    return "";
  }
  return `<span class="tk-bar" aria-hidden="true">${bar.map((s) => `<i class="tk-seg tk-seg--${s.mark}" style="--w:${s.w}"></i>`).join("")}</span>`;
}

/**
 * The card's own controls (§5.8BI): Close (the tab closes, the chat sleeps: data-tk-sleep, as the old Sleep), Rename (the
 * title edited in place), and the Slave and Gantt switches. Shown on hover and focus, always on the open ticket's card
 * and on an idle one, and always where nothing hovers (CSS). FORK 2026-12-08: also Stop (while a turn runs), the Model
 * and Effort menus and Delete (two presses), when app.ts gives the chat's pins.
 */
function controlsHtml(c: TicketChat, esc: Escape): string {
  const id = esc(c.tabId);
  // FORK 2026-12-08 (ticket controls): Stop while a turn or one of its long steps runs, first, where the thumb lands.
  const stop =
    (c.run || c.job) && c.key
      ? `<button type="button" class="tk-c tk-stop" data-tk-stop="${esc(c.key)}" data-hint="${esc(CARD_STOP_HINT)}">■ Stop</button>`
      : "";
  const close = c.closable
    ? `<button type="button" class="tk-c tk-sleep" data-tk-sleep="${id}" data-hint="${esc(CARD_CLOSE_HINT)}">Close</button>`
    : "";
  const sw = (attr: string, label: string, on: boolean, hint: string, disabled: boolean) =>
    `<button type="button" class="tk-c tk-sw${on ? " tk-sw--on" : ""}" role="switch" aria-checked="${on}"` +
    `${disabled ? ` aria-disabled="true"` : ""} ${attr}="${id}" data-hint="${esc(hint)}"><i aria-hidden="true"></i>${label}</button>`;
  const k = c.controls;
  const mid = k
    ? `<button type="button" class="tk-c" data-tk-rename="${id}" data-hint="Rename this worker">Rename</button>` +
      sw("data-tk-slave", "Slave", k.slave.on, k.slave.hint, false) +
      sw("data-tk-gantt", "Gantt", k.gantt.open, k.gantt.hint, !k.gantt.available)
    : "";
  const del =
    c.pins && c.key && c.closable
      ? `<button type="button" class="tk-c tk-del${c.armed ? " tk-del--armed" : ""}" data-tk-delete="${esc(c.key)}"` +
        ` data-hint="${esc(c.armed ? CARD_DELETE_ARMED_HINT : CARD_DELETE_HINT)}">${c.armed ? "Delete for good?" : "Delete"}</button>`
      : "";
  const all = stop + close + mid + pinsHtml(c, esc) + del;
  return all ? `<div class="tk-ctl" role="group" aria-label="This worker">${all}</div>` : "";
}

/** FORK 2026-12-08 (ticket controls): the card's Model and Effort menus, and its slave's when it has one. */
function pinsHtml(c: TicketChat, esc: Escape): string {
  if (!c.pins || !c.key) {
    return "";
  }
  const own = menusHtml(c.key, c.pins, "this worker", esc);
  const ch = c.chain;
  const slave =
    ch?.role === "master" && ch.slaveKey && ch.slavePins
      ? `<span class="tk-pick-who" aria-hidden="true">Slave</span>` +
        menusHtml(ch.slaveKey, ch.slavePins, "the slave", esc)
      : "";
  return own + slave;
}

/** A model's word on the card: Haiku, Sonnet, Opus, Fable, else its bare id. */
function modelWord(id: string): string {
  const bare = bareModel(id);
  return TICKET_MODELS.find((m) => bareModel(m.id) === bare)?.label ?? bare;
}

/**
 * One chat's Model and Effort menus, each showing what the chat stores. The menu is also the display: under Auto its
 * first option names the model the chat last ran on, so no separate model chip is needed (owner, 2026-12-08).
 */
function menusHtml(rawKey: string, p: TicketPins, who: string, esc: Escape): string {
  const key = esc(rawKey);
  const opt = (v: string, label: string, on: boolean) =>
    `<option value="${esc(v)}"${on ? " selected" : ""}>${esc(label)}</option>`;
  const choice = modelChoice(p);
  const defBare = p.defaultModel ? bareModel(p.defaultModel) : null;
  const def = defBare ? modelWord(defBare) : null;
  const ran = p.ran ? modelWord(p.ran) : def;
  const models = TICKET_MODELS.filter((m) => bareModel(m.id) !== defBare);
  if (choice && !models.some((m) => m.id === choice)) {
    models.push({ id: choice, label: bareModel(choice) });
  }
  const modelHint = def
    ? `Model of ${who}. Auto: Thalamus picks, starting from ${def}, the default; it shows the model of the last turn. ${def} cannot be pinned: choosing it is Auto.`
    : `Model of ${who}. Auto: Thalamus picks.`;
  const model =
    `<select class="tk-pick" data-tk-model="${key}" aria-label="Model of ${esc(who)}" data-hint="${esc(modelHint)}">` +
    opt("", ran ? `Auto · ${ran}` : "Auto", choice === "") +
    models.map((m) => opt(m.id, m.label, choice === m.id)).join("") +
    `</select>`;
  const stored = p.effort ?? "";
  const levels = p.efforts.length ? [...p.efforts] : [""];
  if (!levels.includes(stored)) {
    levels.push(stored);
  }
  const effort =
    `<select class="tk-pick" data-tk-effort="${key}" aria-label="Effort of ${esc(who)}" data-hint="${esc(CARD_EFFORT_HINT)}">` +
    levels
      .map((l) => opt(l, l ? `Effort ${EFFORT_WORDS[l] ?? l}` : "Effort Auto", stored === l))
      .join("") +
    `</select>`;
  return model + effort;
}

/** FORK 2026-12-18 (subjects weave): a worker's card shows this many subject badges, then "+N". */
export const WORKER_SUBJECTS_MAX = 3;

/** FORK 2026-12-18 (subjects weave): what the rail needs to draw the subjects each worker served. */
export type RailSubjects = {
  /** The board's cards (the Tasks feed): each step names the worker (ticket key) on it and when it was asked. */
  cards: readonly {
    id: string;
    steps: readonly { ticket: { key: string } | null; askedAt: number }[];
  }[];
  /** The page's subject looks by card id (subjectLooksOf). */
  looks: ReadonlyMap<string, SubjectLook>;
  /** The subject in focus on the page, or null. */
  focus: string | null;
  /** The page's session key match (a step's key is canonical, a tab's may be bare); absent: equal strings. */
  match?: KeyMatch;
};

/** The subjects the workers with these session keys served, newest task first (subject-groups.ts subjectsOfWorker). */
export function workerSubjects(s: RailSubjects, keys: readonly string[]): string[] {
  const own = keys.filter(Boolean);
  if (own.length === 0) {
    return [];
  }
  const match = s.match ?? ((a: string, b: string) => a === b);
  const me = own[0];
  const cards = s.cards.map((c) => ({
    id: c.id,
    steps: c.steps.map((st) => ({
      ticket: st.ticket && own.some((k) => match(st.ticket!.key, k)) ? { key: me } : null,
      askedAt: st.askedAt,
    })),
  }));
  return subjectsOfWorker(cards, me);
}

/** A worker's own key, and its slave's when it drives one (the slave has no card of its own). */
function workerKeysOf(c: TicketChat): string[] {
  return c.chain?.role === "master" && c.chain.slaveKey ? [c.key, c.chain.slaveKey] : [c.key];
}

/**
 * The badges under a worker's title: the newest three, then "+N" that names the rest on hover. The subject in focus is
 * always among the badges shown. Each badge is the shared one (subjectBadgeHtml): a tap focuses its subject.
 */
export function workerSubjectsHtml(ids: readonly string[], s: RailSubjects, esc: Escape): string {
  if (ids.length === 0) {
    return "";
  }
  let shown = ids.slice(0, WORKER_SUBJECTS_MAX);
  if (s.focus && ids.includes(s.focus) && !shown.includes(s.focus)) {
    shown = [...shown.slice(0, WORKER_SUBJECTS_MAX - 1), s.focus];
  }
  const rest = ids.filter((id) => !shown.includes(id));
  const more = rest.length
    ? `<span class="tk-subj-more" data-hint="${esc(rest.map((id) => subjectLook(id, s.looks).name).join(" · "))}">+${rest.length}</span>`
    : "";
  return (
    `<div class="tk-subj" role="group" aria-label="Topics this worker served">` +
    shown
      .map((id) => subjectBadgeHtml(subjectLook(id, s.looks), esc, { focus: id === s.focus }))
      .join("") +
    more +
    `</div>`
  );
}

/**
 * FORK 2026-12-22 (one colour per topic, owner 09:19): a worker that served exactly one topic wears that topic's colour
 * as a thin edge on its body (styles/tickets-rail.css), the colour its chip, Docket card and Gantt bar show. A worker of
 * several topics keeps only its badges: no guess between them. The model colours of its live line stay as they are.
 */
export function topicEdgeAttrs(
  ids: readonly string[],
  s: RailSubjects | undefined,
  esc: Escape,
): string {
  if (!s || ids.length !== 1) {
    return "";
  }
  const look = subjectLook(ids[0], s.looks);
  return ` data-topic-edge="${esc(look.id)}" style="--tk-topic:${esc(look.color)}"`;
}

/** With a subject in focus: " tk-subj-lit" on a card that served it, " tk-subj-dim" on any other; "" without focus. */
function focusClass(ids: readonly string[], s: RailSubjects | undefined): string {
  if (!s?.focus) {
    return "";
  }
  return ids.includes(s.focus) ? " tk-subj-lit" : " tk-subj-dim";
}

/**
 * One ticket card: a focusable button-like box (it holds buttons, so it cannot be a <button>). FORK 2026-12-18: with
 * `subj`, it wears the subjects this worker served and is lit or dimmed by the page's subject focus.
 */
export function ticketHtml(t: Ticket, esc: Escape, subj?: RailSubjects, helpers = ""): string {
  const c = t.chat;
  const ids = subj ? workerSubjects(subj, workerKeysOf(c)) : [];
  const gauge =
    t.gauge === null
      ? ""
      : `<span class="tk-ctx" data-hint="context ${t.gauge} %"><i style="height:${t.gauge}%"></i></span>`;
  const age = c.age
    ? `<time class="tk-age" data-hint="${esc(c.age.hint)}">${esc(c.age.text)}</time>`
    : "";
  const task = t.task
    ? `<p class="tk-task">${t.lead ? `<span class="tk-lead">${esc(t.lead)}</span>` : ""}${esc(t.task)}</p>`
    : `<p class="tk-task tk-task--wait">${t.lead ? `<span class="tk-lead">${esc(t.lead)}</span>` : ""}…</p>`;
  const live =
    t.live === null
      ? ""
      : `<div class="tk-live"${t.liveColor ? ` style="--tk-live:${esc(t.liveColor)}"` : ""}>${esc(t.live)}</div>`;
  const label = `${c.title}, ${STATE_WORDS[t.state]}`;
  const card =
    (t.state === "hold" || t.state === "need") && c.cards && c.cards.n > 0
      ? ` data-tk-card="${esc(c.cards.first)}"`
      : "";
  return (
    `<div class="tk-w tk-st-${t.state}${c.current ? " tk-sel" : ""}${focusClass(ids, subj)}" role="button" tabindex="0" data-tk-tab="${esc(c.tabId)}"${card}${topicEdgeAttrs(ids, subj, esc)} aria-label="${esc(label)}"${c.current ? ' aria-current="true"' : ""}>` +
    `<div class="tk">` +
    `<div class="tk-stub">${icoHtml(STATE_ICON[t.state], t.state === "work")}${gauge}</div>` +
    `<div class="tk-body">` +
    `<div class="tk-top"><b class="tk-title" data-hint="${esc(c.title)}"><span class="tk-icon">${c.iconHtml}</span> ${esc(c.title)}</b>${age}</div>` +
    (c.runs === undefined ? "" : runsOnHtml(c.runs, esc)) +
    (subj ? workerSubjectsHtml(ids, subj, esc) : "") +
    task +
    live +
    `<div class="tk-foot">${t.chips.map((ch) => chipHtml(ch, esc)).join("")}${barHtml(t.bar)}</div>` +
    helpers +
    controlsHtml(c, esc) +
    `</div></div></div>`
  );
}

const JOB_ICON: Record<JobTicketState, string> = { work: "↻", done: "✓", fail: "✗", stop: "■" };
const JOB_WORDS: Record<JobTicketState, string> = {
  work: "working",
  done: "done",
  fail: "failed",
  stop: "stopped",
};

/**
 * One job's card: a chat's card set in under the chats, with a rule in the job's colour, no gauge and no Sleep. An
 * ended one carries × (forget the card; the work stays in the chat). It is a button-like box, like a chat's card.
 * FORK 2026-12-18 (subjects weave): a helper wears no subject badges; with a subject in focus it dims, as every card
 * that is not a worker of that subject does.
 */
export function jobTicketHtml(t: JobTicket, esc: Escape, subj?: RailSubjects): string {
  const j = t.job;
  const time = t.time
    ? `<time class="tk-age" data-hint="${esc(t.time.hint)}">${esc(t.time.text)}</time>`
    : "";
  const task = t.task ? `<p class="tk-task">${esc(t.task)}</p>` : "";
  const live =
    t.live === null
      ? ""
      : `<div class="tk-live"${t.stalled ? "" : ` style="--tk-live:${esc(j.color)}"`}>${esc(t.live)}</div>`;
  const rm =
    t.state === "work"
      ? ""
      : `<button type="button" class="tk-rm" data-tk-rm="${esc(j.id)}" aria-label="Remove this card" data-hint="Remove this card. The work stays in the chat.">×</button>`;
  const cls = `tk-w tk-job tk-jst-${t.state}${t.stalled ? " tk-stall" : ""}${focusClass([], subj)}`;
  return (
    `<div class="${cls}" role="button" tabindex="0" data-tk-job="${esc(j.id)}" data-tk-job-kind="${esc(j.kind)}" aria-label="${esc(`${j.label}, ${JOB_WORDS[t.state]}`)}" style="--tk-job:${esc(j.color)}">` +
    `<div class="tk">` +
    `<div class="tk-stub">${icoHtml(JOB_ICON[t.state], t.state === "work" && !t.stalled)}</div>` +
    `<div class="tk-body">` +
    `<div class="tk-top"><b class="tk-title" data-hint="${esc(j.label)}"><span class="tk-icon">${j.iconHtml}</span> ${esc(j.label)}</b>${time}</div>` +
    task +
    live +
    `<div class="tk-foot">${t.chips.map((ch) => chipHtml(ch, esc)).join("")}${barHtml(t.bar)}${rm}</div>` +
    `</div></div></div>`
  );
}

export type RailView = {
  area: { id: string; name: string };
  groups: RailGroups;
  /** How many asleep chips fit (asleepCut); the rest go behind "+n". */
  asleepShown: number;
  /** FORK 2026-12-18 (subjects weave): the board's cards, looks and focus; absent: cards carry no subjects. */
  subjects?: RailSubjects;
  /** FORK 2026-12-18 (helpers inside their worker): the tab ids whose swarm of helpers is unfolded. */
  swarmOpen?: ReadonlySet<string>;
  /** FORK 2026-12-24 (phone offline): the phone app has no door; an empty list then means "not known", not "none". */
  offline?: boolean;
};

/** The rail's head: the ticket icon and the area, the counts, and + (a new chat in this area). */
export function railHeadHtml(v: RailView, esc: Escape): string {
  return (
    `<div class="tk-head">` +
    `<span class="tk-head-title"><span aria-hidden="true">🎫</span> Workers · ${esc(v.area.name)}</span>` +
    `<span class="tk-count">${esc(railCountWords(v.groups))}</span>` +
    `<button type="button" class="tk-add" data-tk-new="${esc(v.area.id)}" aria-label="New chat in this area" data-hint="New chat in this area">+</button>` +
    `</div>`
  );
}

function groupHtml(
  words: string,
  tickets: readonly Ticket[],
  esc: Escape,
  jobsIn: readonly JobTicket[] = [],
  v?: RailView,
): string {
  const subj = v?.subjects;
  const nested = v ? nestedJobIds(v.groups) : new Set<string>();
  const jobs = jobsIn.filter((t) => !nested.has(t.job.id));
  const helpers = (t: Ticket) =>
    helpersHtml(
      t.chat.tabId,
      v?.groups.helpers?.get(t.chat.tabId),
      !!v?.swarmOpen?.has(t.chat.tabId),
      esc,
    );
  return tickets.length + jobs.length === 0
    ? ""
    : `<div class="tk-sec">${esc(words)}</div>${tickets.map((t) => ticketHtml(t, esc, subj, helpers(t))).join("")}${looseHtml(jobs, esc, v)}`;
}

/**
 * Helpers whose worker has no card here (its chat is asleep, or it is the mega-chat itself): never a worker-like card.
 * They gather by the chat that set them running under one quiet "↳ <chat>" line, as mini rows or a folded swarm.
 */
function looseHtml(jobs: readonly JobTicket[], esc: Escape, v?: RailView): string {
  const byParent = new Map<string, JobTicket[]>();
  for (const t of jobs) {
    const k = t.job.parentKey || `job:${t.job.id}`;
    byParent.set(k, [...(byParent.get(k) ?? []), t]);
  }
  return [...byParent.entries()]
    .map(([k, list]) => {
      const id = `loose:${k}`;
      const who = list[0].job.parent;
      const head = who
        ? `<div class="tk-loose-head" data-hint="${esc(`Helpers set running by ${who}`)}">↳ ${esc(cutTitle(who, 30))}</div>`
        : "";
      return `<div class="tk-loose${focusClass([], v?.subjects)}">${head}${helpersHtml(id, list, !!v?.swarmOpen?.has(id), esc).replace('<div class="tk-helpers">', '<div class="tk-helpers tk-helpers--loose">')}</div>`;
    })
    .join("");
}

/** The group "Done": the jobs that ended well, and a "clear" that removes every one of this area's. */
function doneHtml(v: RailView, esc: Escape): string {
  const nested = nestedJobIds(v.groups);
  const done = (v.groups.done ?? []).filter((t) => !nested.has(t.job.id));
  return done.length === 0
    ? ""
    : `<div class="tk-sec tk-sec--done">Done<button type="button" class="tk-clear" data-tk-clear="${esc(v.area.id)}" data-hint="Remove every Done card of this area. The work stays in the chats.">clear</button></div>` +
        looseHtml(done, esc, v);
}

/**
 * The rail's scrolling list: the groups in order (an empty one is not drawn), or one muted line when nothing is open.
 * Needs you, Working, With the butler (a butler area), Idle, Done, Asleep; a group's job cards follow its chat cards.
 */
export function railListHtml(v: RailView, esc: Escape): string {
  const g = v.groups;
  let html =
    openCount(g) + jobCount(g) === 0
      ? `<div class="tk-empty">${v.offline ? "📴 Offline: the workers list comes from the Pi" : "No open workers"}</div>`
      : groupHtml("Needs you", g.needs, esc, g.jobNeeds, v) +
        groupHtml("Working", g.working, esc, g.jobWorking, v) +
        groupHtml("With the butler", g.withButler ?? [], esc, g.jobButler, v) +
        groupHtml("Idle · close?", g.idle, esc, [], v) +
        doneHtml(v, esc);
  if (g.asleep.length > 0) {
    const shown = Math.max(0, Math.min(v.asleepShown, g.asleep.length));
    const more = g.asleep.length - shown;
    html +=
      `<div class="tk-sec">Asleep · click to wake</div><div class="tk-asleep">` +
      g.asleep
        .slice(0, shown)
        .map(
          (a) =>
            `<button type="button" class="tk-nap" data-tk-wake="${esc(a.key)}" data-hint="${esc(`Wake ${a.title}`)}">${esc(cutTitle(a.title, ASLEEP_NAME_MAX))}</button>`,
        )
        .join("") +
      (more > 0
        ? `<button type="button" class="tk-nap tk-nap--more" data-tk-more="${esc(v.area.id)}" data-hint="All closed chats of this area, in Projects">+${more}</button>`
        : "") +
      `</div>`;
  }
  return html;
}
