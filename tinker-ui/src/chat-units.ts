import { isAgentPrompt, ownerWords } from "../../src/shared/prompt-envelope.js";
import { answerWorkersHtml, sentWorkers } from "./answer-workers.js";
import { canonSessionKey } from "./areas.js";
import { railCapHtml, railSegmentHtml, type ChatRail, type RailModel } from "./chat-rail.js";
import { settleChoices, type ChoicesState } from "./choices-block.js";
import { historyRowIdentity, historyRowTime } from "./history-reconcile.js";
import { detectInjectedContext } from "./injected-context.js";
import { parseCronPrompt } from "./recall-line.js";
import {
  narrationIndices,
  opensSpokenLine,
  sentBackAnswerIndices,
  spokenLineIndices,
  type RunMsgKind,
} from "./reply-grouping.js";
import {
  limitNoticeKey,
  silentReport,
  reportActsHtml,
  reportFoldHtml,
  reportFrom,
  reportKey,
  reportTask,
  reportTicketOf,
  reportTime,
  reportTitle,
  rowText,
  shownReceipt,
  type AreaTicket,
  type ExchangeMark,
  type MarkInfo,
  type MarkWhy,
  type Receipt,
} from "./report-acts.js";
import { isFractalSectionText } from "./sectioned-reply.js";
/**
 * The chat transcript as KEYED UNITS — the run builder that used to live inline in app.ts
 * `updateChat` (plan task 9, `docs/superpowers/plans/2026-09-23-chat-history-incremental-rehaul.md`
 * in jarvis-icu).
 *
 * `updateChat` concatenated every row's HTML into one string and assigned it with `innerHTML` on
 * every repaint, including every streaming delta. This module builds the SAME markup, in the same
 * order, but as a list of units, each carrying a stable key: one per row, except a finished run's
 * collapsed "▸ Reasoning" group, which is one unit (its wrapper holds many rows), plus the thinking
 * indicator and the queued prompts. Joining the units' `html` gives, byte for byte, the string the
 * inline builder produced; a keyed renderer (chat-render.ts) can instead touch only the units whose
 * HTML changed.
 *
 * Everything app.ts owns (renderMsg, the stream cursors, the expanded set, the thinking indicator,
 * the queue) is injected, so the grouping rules are testable here with no browser entry point.
 */
import { placeStopBubbles, type StopBubble } from "./stop-bubble-placement.js";
import {
  fillSubjectChips,
  topicBlocks,
  AUTOREMIND_ID,
  inferWakeTopics,
  rowSubject,
  rowWithoutSubject,
  rowWithoutQuotedMarks,
  subjectChipSlot,
  subjectFocusLineHtml,
  subjectLook,
  subjectStatesOf,
  type SubjectExchange,
  type SubjectMark,
  type SubjectLook,
  type SubjectStates,
} from "./subject-groups.js";
import { detectAgentMessage, detectSystemNotice, stripRecallPack } from "./system-notice.js";
import { placeTimingBoxes } from "./timing-owner.js";
import { soleTicketKey, ticketKeysOf } from "./wake-task.js";

/** FORK 2026-12-28 (unsorted wakes): an Auto-remind fire, as megachat-reminder.mjs REMINDER_MARK opens it. */
const REMINDER_LINE_RE = /^(?:\[[^\]\n]*\]\s*)?⟦AGENT:⏰ Reminder⟧/m;

/** A transcript row as the renderer reads it: server wire JSON plus the client's `_` stamps. */
// oxlint-disable-next-line typescript-eslint/no-explicit-any
type Row = any;

export type ToolResultMap = Map<string, { content: string; isError: boolean }>;
export type ToolNameMap = Map<string, { name: string; input: unknown }>;

/** One keyed piece of the chat's markup. `html` may be empty (a row that paints nothing). */
export type ChatUnit = { key: string; html: string };

export type ChatUnitDeps = {
  renderMsg: (
    msg: unknown,
    idx: number,
    isThinking: boolean,
    globalResults: ToolResultMap,
    globalToolNames: ToolNameMap,
    hasStructuredReasoning?: boolean,
  ) => string;
  /** The real user text of a user row, or null when the row is entirely system-injected. */
  extractUserText: (msg: unknown) => string | null;
  expandedTools: ReadonlySet<string>;
  /** The live stream's run and bubble, exactly as app.ts holds them (null = nothing streaming). */
  streamRunId: string | null;
  streamMsgUid: string | null;
  esc: (s: string) => string;
  skillNoticesHtmlAfter: (
    view: unknown[],
    userIdx: number,
    isBoundary: (m: unknown) => boolean,
  ) => string;
  renderThinkingIndicator: () => string;
  /** Prompts queued for the tab on screen; they are not in `messages`. */
  queuedRows: () => readonly unknown[];
  /**
   * The amygdala's window and cards for the run that just ended: `userMsg` is the prompt the run answers (null before the
   * first prompt), `nextUserMsg` the prompt that ends it (null at the end of the chat). Returns "" when nothing is drawn.
   */
  amygdalaAfterRun?: (
    userMsg: unknown,
    nextUserMsg: unknown,
    placed?: ReadonlySet<string>,
  ) => string;
  /** The run's stop-check bubbles, drawn between the answers (stop-bubble-placement.ts). */
  amygdalaStopBubbles?: (userMsg: unknown, nextUserMsg: unknown) => StopBubble[];
  /** When a row began, for placing those bubbles. */
  rowStartedAt?: (msg: unknown) => number | undefined;
  /**
   * FORK 2026-11-13 — when a stop check sent a reply of the tab on screen back to the agent: one
   * time per send-back the gateway enforced (amygdala-ui.ts `sendBackTimes`). Read with
   * `rowStartedAt` to find the answer each one judged, which is then never folded (reply-grouping.ts
   * `sentBackAnswerIndices`). Absent or empty: no send-back is known and nothing changes.
   */
  sendBackTimes?: () => readonly number[];
  /**
   * The background Fractal's card for the run that answers `userMsg` (fractal-card.ts), or "" when
   * that prompt has none. Drawn right under the run, before the amygdala's window.
   */
  fractalAfterRun?: (userMsg: unknown) => string;
  /** The amygdala's cards that belong at the very end of the chat, above the thinking indicator. */
  amygdalaTail?: () => string;
  /**
   * FORK 2026-11-14 — the open JOB TRAILS of this chat (job-trail.ts): the work of the agents behind a long
   * job, opened from its row under the thinking dots. `at` null: the job runs, and its trail is drawn at the
   * end of the chat, above the amygdala's tail and the indicator. `at` a time: the job has ended, and its
   * trail stays in the run that was going on then (found with `rowStartedAt`), so the wake that reports the
   * job lands after it. A trail no run can hold is drawn at the end. Absent = no trails.
   */
  jobTrails?: () => ReadonlyArray<{ key: string; html: string; at: number | null }>;
  /**
   * FORK 2026-10-21 — the purple ask-session cards (ask-session-card.ts) of a finished run whose Reasoning group is
   * folded: `rows` are the rows the group folds. Drawn right under the group, so a woken session's question and
   * answer stay in the feed after the turn ends. "" draws nothing; absent = no cards outside the fold.
   */
  askCardsInFold?: (rows: readonly unknown[], results: ToolResultMap) => string;
  /**
   * FORK 2026-10-01 — the answering model's rail for one run (chat-rail.ts): `rows` are the run's
   * rows, `prev` the model the previous run resolved to. Null draws no rail. Absent = no rails.
   * FORK 2026-10-05 — `tail` marks the chat's last run, the only one a turn in flight can be (a
   * prompt typed during a turn waits in the queue, outside `view`). A `model` of null is a pending
   * rail (chat-rail.ts PENDING_RAIL): its room kept, nothing painted, nothing handed to `prev`.
   * FORK 2026-11-12 — `prompt` is the prompt row the run answers (null for a run with none): it
   * carries the run's id, which is how the rail finds the turn's thinking effort.
   */
  runRail?: (
    rows: readonly unknown[],
    prev: RailModel | null,
    tail: boolean,
    prompt: unknown,
  ) => { rail: ChatRail; model: RailModel | null } | null;
  /**
   * FORK 2026-10-02 (an expanded item must never collapse on its own) — asked
   * for a finished run's Reasoning group that `expandedTools` does not already open, with the group
   * id and the markup of the rows it folds. True opens it. app.ts answers once per group, as it
   * first forms: open when the owner had opened a row inside it while the turn ran, so the turn-end
   * fold never hides what he was reading; the answer is written into `expandedTools`, so a later
   * click closes the group like any other. Absent = closed, as before.
   */
  openGroupOnForm?: (groupId: string, innerHtml: string) => boolean;
  /**
   * FORK 2026-12-03 (look.ts, the choice "See all steps" off) — true while a turn runs in the tab on screen: the last
   * run is then folded AS IT GROWS, in the same group it ends in, and only its newest step, a tool that failed after it
   * and the answer stay in view. Absent or false = the steps stay flat until the turn ends, as always.
   */
  foldLive?: boolean;
  /** FORK 2026-12-21 (timing-owner.ts) — a turn runs in the tab on screen. Absent: `reports.tailInFlight` says so. */
  turnInFlight?: boolean;
  /**
   * FORK 2026-12-06 (report acts, tinker-ui.md §5.8BM) — set only in the mega view (the area switch on, an area's root
   * chat on screen). Each complete REPORT (an exchange opened by a prompt, his own or an agent's or the
   * system's, opensAnswerWithActs) gets Read and Discuss under its answer, or, when its key is in `readKeys`, is folded whole to one
   * line. Absent: nothing changes, byte for byte.
   */
  reports?: ReportDeps;
};

/** What the feed needs to draw reports (report-acts.ts holds the pure parts). */
export type ReportDeps = {
  /** The keys of the reports he marked Read in this chat (report-acts.ts readKeysFor). */
  readKeys: ReadonlySet<string>;
  /** The chat's turn is still going: its last exchange is not complete yet, whatever its rows say. */
  tailInFlight: boolean;
  /** Report key → the one plain line of a Read or an Open that the server did not take. */
  errors?: ReadonlyMap<string, string>;
  /** Report key → who set its mark and why (report-acts.ts markInfosFor): a butler's reason shows on the folded line. */
  marks?: ReadonlyMap<string, MarkInfo>;
  /** FORK 2026-12-18 (topic blocks) — the area's backfill: opening row id (`oc:<id>`) → its topic's card id. */
  topicMap?: ReadonlyMap<string, string>;
  /** FORK 2026-12-28 (unsorted wakes): a ticket's session key -> its one card on the board (inferWakeTopics). */
  ticketTopics?: ReadonlyMap<string, string>;
  /** FORK 2026-12-22 (docket clearing): a joined card's id → the card it went into; its marks gather there. */
  topicAlias?: ReadonlyMap<string, string>;
  /**
   * FORK 2026-12-13 (response receipts) — report key → his receipt (report-acts.ts receiptsFor, this page's unconfirmed
   * ticks over it). Absent: no Read tick state and no hint beyond "unseen" under a report, none on a folded line.
   */
  receipts?: ReadonlyMap<string, Receipt>;
  /** Called once per exchange, in order: a complete report with what its taps need, or `report: null`. */
  seen?: (x: ExchangeMark & { found?: ReportFound }) => void;
  /**
   * FORK 2026-12-06 (report open, round 3) — the tickets of the area on screen, as the tickets rail lists them: a
   * ticket's wake whose chat is one of them gets Full answer (report-acts.ts reportTicketOf). Absent: no such button.
   */
  tickets?: readonly AreaTicket[];
  workers?: { root: string; subjects: ReadonlyMap<string, readonly string[]> };
  /** The page's session-key comparison (`tinker:x` = `agent:main:tinker:x`); exact equality when absent. */
  keysMatch?: (a: string, b: string) => boolean;
  /**
   * FORK 2026-12-17 (mega-chat subjects, subject-groups.ts) — the area's board cards as looks, by card id: a tagged
   * answer's chip, its cycle's bar and its faint line show them. Absent or a card it lacks: the fallback look.
   */
  subjects?: ReadonlyMap<string, SubjectLook>;
  /**
   * FORK 2026-12-18 (subjects weave, tinker-ui/SUBJECTS-WEAVE.md §4) — the subject in focus (app.ts
   * subjectFocusNow): its exchanges are gathered at the bottom (topic gather), a line on top says so. Absent or null:
   * every exchange shows, as before.
   */
  focus?: string | null;
  /** The OPEN subjects he folded in this area (ids): each is one closed bar at its latest message. */
  foldedSubjects?: ReadonlySet<string>;
  /** FORK 2026-12-18 (topic gather): the subjects he dismissed in this chat, with when; each is one line. */
  dismissedSubjects?: ReadonlyMap<string, number>;
  reopenedSubjects?: ReadonlyMap<string, number>;
  rememberOpenTopics?: (ids: readonly string[]) => void;
  pendingSubjects?: ReadonlyMap<string, readonly number[]>;
  /** FORK 2026-12-25: the unit keys on his screen at the last paint (app.ts chatOnScreenNow); none folds by itself. */
  onScreen?: ReadonlySet<string>;
  /** FORK 2026-12-25: report keys he glimpsed or read before the rest cutoff (subject-groups REST_CUTOFF). */
  restedBefore?: ReadonlySet<string>;
  /** Called once per paint with each subject's unread count, the open ones and the closed ones. */
  subjectsSeen?: (states: SubjectStates) => void;
};

/** A complete report as the feed drew it: its key, its answer's source, its opening row and its folded line. */
export type ReportFound = {
  key: string;
  /** The answer's rows' words, in order: what Discuss reads (its `points` block, headings, lead-ins). */
  source: string;
  /** The unit key of its opening row: the first unit of the exchange on the page. */
  openerUnit: string;
  /** The opening row's words (its `⟦AGENT:…⟧` mark and any `⟦TASK⟧` line in them): what Dismiss sends reads it. */
  openerText: string;
  /** The wake's task line (report-acts.ts reportTask), or "". */
  task: string;
  /** The session key of the ticket whose chat holds the whole answer (reportTicketOf), or "": no Full answer. */
  ticket: string;
  /** The folded line's gist: the task line when there is one, else reportTitle. */
  title: string;
  from: string;
  time: string;
  folded: boolean;
  /** Set when the butler folded it: its reason, and its note for the line's tooltip. */
  why?: MarkWhy;
  note?: string;
  /** FORK 2026-12-13 (response receipts): the unit key of the answer's first row, the head the glimpse rule watches. */
  answerUnit: string;
  /** His receipt as the report shows it (report-acts.ts shownReceipt); present only when the deps carry receipts. */
  receipt?: Receipt;
};

/** Key of the thinking-indicator unit (it is never a row). */
export const THINKING_UNIT_KEY = "~thinking";

/**
 * A row's unit key: the identity Task 8's merge uses (`oc:<transcript id>` / `ext:<cli uuid>`,
 * history-reconcile's historyRowIdentity), else the client's own stable `_uid` (msg-order
 * stampOrder), else the row's position as a last resort. The key only decides which DOM node a
 * unit may reuse; the renderer still compares the HTML, so a wrong reuse is impossible.
 */
export function chatRowKey(row: unknown, index: number): string {
  const id = historyRowIdentity(row);
  if (id) {
    return id;
  }
  const uid = (row as { _uid?: unknown } | null)?._uid;
  return typeof uid === "string" && uid.length > 0 ? `u:${uid}` : `i:${index}`;
}

/**
 * FORK 2026-12-06 (choice buttons) — who wrote a prompt row: the owner, or someone else (an agent or the gateway:
 * `⟦AGENT…⟧`, `⟦OVERSEER⟧`, `[System]`, another session's message, injected context). Null when the row is no prompt:
 * a reply, a tool result, a rewound exchange, a row the system injected whole. The same tests the page uses to draw a
 * row as not his (prompt-envelope.ts ownerWords and isAgentPrompt, injected-context.ts, system-notice.ts).
 * FORK 2026-12-06 (report acts): split out of ownerAnswerOf, so the report test (isReportOpener) is this one test.
 */
export function promptAuthorOf(
  row: Row,
  extractUserText: (msg: unknown) => string | null,
): { by: "owner" | "other"; text: string } | null {
  if (!row || row._rewoundExchange || (row.role ?? "").toLowerCase() !== "user") {
    return null;
  }
  const c = Array.isArray(row.content) ? row.content : [];
  if (c.length > 0 && !c.some((b: Row) => b.type !== "tool_result")) {
    return null;
  }
  const text = extractUserText(row);
  if (text === null) {
    return null;
  }
  const other =
    detectInjectedContext(text) ||
    detectSystemNotice(text) ||
    detectAgentMessage(text) ||
    isAgentPrompt(text) ||
    // FORK 2026-12-13 (recall line): a cron turn, or a turn that is only a recall pack, is the system's, not his.
    (() => {
      const rest = stripRecallPack(text);
      return !!parseCronPrompt(rest) || (rest !== text && !rest.trim());
    })();
  return { by: other ? "other" : "owner", text };
}

/** The owner's own words in a prompt row, or null when the row is not his prompt (promptAuthorOf). */
function ownerAnswerOf(row: Row, extractUserText: (msg: unknown) => string | null): string | null {
  const a = promptAuthorOf(row, extractUserText);
  return a?.by === "owner" ? (ownerWords(a.text) ?? null) : null;
}

/**
 * FORK 2026-12-11 (acts on every answer) — a row that opens an exchange whose complete answer gets Dismiss and Discuss
 * in the mega view: any prompt, his own or one an agent or the system wrote. The mega-chat carries several subjects at
 * once and each answer is about one: Discuss answers that subject without retyping which, Dismiss folds what he has
 * read. Both needs hold whoever opened the exchange (2026-12-11 21:57: buttons on only half the answers).
 */
export function opensAnswerWithActs(
  row: Row,
  extractUserText: (msg: unknown) => string | null,
): boolean {
  return promptAuthorOf(row, extractUserText) !== null;
}

/**
 * FORK 2026-12-06 (report acts) — a row an agent or the system wrote, not the owner. Since 2026-12-11 it no longer
 * decides which answers get the buttons (opensAnswerWithActs does); it still joins two agent rows back to back into
 * one exchange (joinsNext).
 */
export function isReportOpener(
  row: Row,
  extractUserText: (msg: unknown) => string | null,
): boolean {
  return promptAuthorOf(row, extractUserText)?.by === "other";
}

/**
 * FORK 2026-12-06 (report acts) — the exchanges of a chat the page does not show, from its served rows: the feed's own
 * run grouping and report test (buildChatUnits with nothing drawn), so a page showing another area, or a page that
 * just loaded, applies the same seen rule as the page that has the chat on screen.
 */
export function reportExchanges(
  view: Row[],
  extractUserText: (msg: unknown) => string | null,
  tailInFlight: boolean,
): ExchangeMark[] {
  const out: ExchangeMark[] = [];
  buildChatUnits(view, {
    renderMsg: () => "",
    extractUserText,
    expandedTools: new Set(),
    streamRunId: null,
    streamMsgUid: null,
    esc: (t) => t,
    skillNoticesHtmlAfter: () => "",
    renderThinkingIndicator: () => "",
    queuedRows: () => [],
    reports: {
      readKeys: new Set(),
      tailInFlight,
      seen: (x) => out.push({ report: x.report, at: x.at }),
    },
  });
  return out;
}

/** Repeated provider notices can have a wake and timing box between them. Keep the
 * newest visible with a toggle for its predecessors. Never cross a reader's prompt. */
function noticeFolds(view: Row[], deps: ChatUnitDeps, liveTail: boolean) {
  const folds = new Map<number, { id: string; count: number; last: number }>();
  let previous: string | null = null;
  let last = -1;
  for (let j = 0; j < view.length; j++) {
    const row = view[j];
    if (row._isPhaseTiming || (row.role === "user" && isReportOpener(row, deps.extractUserText)))
      continue;
    const key =
      row.role === "assistant" && !row._temporary && !(liveTail && j === view.length - 1)
        ? limitNoticeKey(rowText(row))
        : null;
    if (key && key === previous) {
      const fold = folds.get(last) ?? {
        id: `limits-${chatRowKey(view[last], last)}`,
        count: 1,
        last,
      };
      fold.count++;
      fold.last = j;
      folds.set(last, fold);
      folds.set(j, fold);
    }
    previous = key;
    last = j;
  }
  return folds;
}

export function buildChatUnits(page: Row[], deps: ChatUnitDeps): ChatUnit[] {
  const { extractUserText, expandedTools, streamRunId, streamMsgUid, esc } = deps;
  // FORK 2026-12-17 (mega-chat subjects) — THE ONE PLACE THE SUBJECT MARKER LEAVES. The butler ends a mega-chat answer
  // with `⟦subject:<card id>⟧` (subject-groups.ts); every row is drawn, and every report is keyed and titled, from the
  // row without it (rowWithoutSubject: the row itself when it has none, so every other chat draws byte for byte).
  const renderMsg: ChatUnitDeps["renderMsg"] = (msg, ...rest) =>
    deps.renderMsg(rowWithoutQuotedMarks(rowWithoutSubject(msg)), ...rest);
  const units: ChatUnit[] = [];
  // FORK 2026-12-06 (choice buttons) — a reply's choices block is LIVE until the owner's next prompt,
  // then ANSWERED by it (choices-block.ts settleChoices). The state is a pure function of the
  // transcript, so a reload draws it again from the prompt that follows, with nothing stored. A
  // prompt still in the queue answers too. A turn an agent or the gateway wrote is not his answer:
  // the buttons stay live after it. A row with no block keeps renderMsg's HTML byte for byte.
  let queuedAnswer: string | null | undefined;
  const choicesStateAt = (j: number): ChoicesState => {
    for (let k = j + 1; k < view.length; k++) {
      const text = ownerAnswerOf(view[k], extractUserText);
      if (text !== null) {
        return { kind: "answered", text };
      }
    }
    if (queuedAnswer === undefined) {
      queuedAnswer = null;
      for (const q of deps.queuedRows()) {
        queuedAnswer = ownerAnswerOf(q, extractUserText);
        if (queuedAnswer !== null) {
          break;
        }
      }
    }
    return queuedAnswer === null ? { kind: "live" } : { kind: "answered", text: queuedAnswer };
  };
  const settled = (j: number, html: string): string =>
    html.includes("data-choices") && (view[j].role ?? "").toLowerCase() === "assistant"
      ? settleChoices(html, choicesStateAt(j))
      : html;
  // Identify intermediate "thinking" assistant messages: in each run
  // (bounded by user messages), all assistant text messages except the last
  // are thinking steps. If streaming is active, ALL assistant texts in the
  // current run are thinking (the live answer is a temporary message).
  // Tool result user messages are NOT run boundaries — they're mid-run tool responses.
  const isRunBoundary = (m: Row) => {
    // FORK 2026-10-02 — a session-reset divider (history-paging.ts resetDividerRow) closes the
    // archive's last run like a prompt does; inside the run it would fold into its Reasoning group.
    if (m._resetDivider === true) {
      return true;
    }
    // FORK: Fractal reflection responses start a new run
    // (sessions.send injects them as assistant messages, so they won't have a user boundary)
    const mc = Array.isArray(m.content) ? m.content : [];
    const firstText =
      mc.find((b: Row) => b.type === "text" && b.text)?.text ??
      (typeof m.content === "string" ? m.content : "");
    // FORK 2026-08-15 — shared predicate, so `🌿 FRACTAL ACTION:` (the prefix a reflection that
    // actually changed something must use) becomes a boundary exactly like the clean `🌿 FRACTAL:`.
    // Before this the two variants produced two different run shapes and two different bugs.
    if (isFractalSectionText(firstText as string)) {
      return true;
    }

    if ((m.role ?? "").toLowerCase() !== "user") {
      return false;
    }
    const c = Array.isArray(m.content) ? m.content : [];
    // Pure tool_result messages are part of the run, not boundaries
    if (c.length > 0 && !c.some((b: Row) => b.type !== "tool_result")) {
      return false;
    }
    // System-injected user messages (runtime context, subagent results) are not boundaries
    if (extractUserText(m) === null) {
      return false;
    }
    // FORK 2026-12-18 (compaction mid-turn) — Claude Code compacts INSIDE a turn and stores the summary as a user row,
    // between two tool calls of the same answer. As a boundary it cut the exchange in two: the owner's prompt kept the
    // first sentence and one tool call, and the final answer (choices, points, topic marker) opened a second exchange
    // under the summary, so the prompt lost its topic. The summary is the system talking, not a prompt: it folds into
    // the turn it interrupted (intermediate, like a tool result) and is still drawn there.
    if (detectInjectedContext(extractUserText(m))?.kind === "compaction-summary") {
      return false;
    }
    return true;
  };
  // FORK 2026-12-21 (timing-owner.ts) — each TURN TIMING box is drawn in its own turn, or not at all while that turn is
  // not on the page. Everything below reads `view`; the page's own rows are never moved.
  const { view, starting } = placeTimingBoxes(page, {
    isBoundary: isRunBoundary,
    textOf: extractUserText,
    inFlight: deps.turnInFlight ?? deps.reports?.tailInFlight === true,
  });
  // While a run is starting, the page's last turn is not the one in flight: it is as finished as it was.
  const tailIsLive = starting.length === 0;
  const tailInFlight = deps.reports?.tailInFlight === true && tailIsLive;
  // FORK 2026-09-08 (no heuristic dedup of any kind) — the
  // 2026-09-07 render-time dedup that sat here is DELETED, not disabled. It was scaffolding around
  // `messages = incoming` in loadChat, which is the defect that manufactured the duplicates and is
  // itself gone (see history-reconcile.ts). The page is paper: what was written is painted, once,
  // in the order it was written. No rule here may drop a row.
  const notices = deps.reports
    ? noticeFolds(view, deps, tailInFlight || streamMsgUid !== null)
    : undefined;
  const thinkingSet = new Set<number>();
  // FORK 2026-11-13 — the tab's send-backs, read once per paint (the mark below uses them).
  const sendBacks = deps.rowStartedAt ? (deps.sendBackTimes?.() ?? []) : [];
  {
    let runStart = 0;
    for (let i = 0; i <= view.length; i++) {
      const isUserOrEnd = i === view.length || isRunBoundary(view[i]);
      if (!isUserOrEnd) {
        continue;
      }
      const assistantTextIndices: number[] = [];
      for (let j = runStart; j < i; j++) {
        const m = view[j];
        if ((m.role ?? "").toLowerCase() !== "assistant") {
          continue;
        }
        const c = Array.isArray(m.content) ? m.content : [];
        const hasText = c.some((b: Row) => b.type === "text" && (b.text ?? "").trim());
        const plainText = typeof m.content === "string" && (m.content as string).trim();
        if (!hasText && !plainText) {
          continue;
        }
        // FORK: Fractal responses are NOT real assistant text — they render as
        // their own collapsed block. Exclude them so the real answer before
        // a fractal isn't demoted to "thinking".
        // FORK 2026-08-15 — the test used to be a literal `startsWith("🌿 FRACTAL:")`, which missed
        // `🌿 FRACTAL ACTION:` (the prefix the injection mandates whenever the reflection actually
        // changed something). Shared predicate now, so this and sectioned-reply's splitter cannot
        // drift. This exclusion is load-bearing for reply-grouping's cutoff: a 🌿 bubble counted as
        // answer text would push the cutoff past the reflection's own tool calls and demote the
        // real answer all over again.
        const firstTextBlock =
          c.find((b: Row) => b.type === "text" && b.text)?.text ?? (plainText || "");
        if (isFractalSectionText(firstTextBlock as string)) {
          continue;
        }
        // FORK: Fractal prompts are hidden entirely — don't count them
        if ((firstTextBlock as string).includes("# FRACTAL REFLECTION")) {
          continue;
        }
        // FORK: System messages (warnings, errors, retries, prefrontal) must NEVER
        // collapse into reasoning groups — they are user-facing status updates.
        // FORK 2026-08-24 — the timing block joins that list. It is an assistant message with
        // non-empty text, so it counted as an answer bubble here: it inflated `textLen` for the
        // dominant-answer guard and could be classified as narration, and downstream it made the
        // run look like it already had an answer. It is chrome about the turn, not the turn.
        if (
          m._isWarning ||
          m._isError ||
          m._isOverloadRetry ||
          m._isPrefrontal ||
          (m as any)._isPhaseTiming ||
          (m as any)._isReasoning
        ) {
          continue;
        }
        assistantTextIndices.push(j);
      }
      // FORK 2026-06-19 (bug A — STRUCTURAL, replaces position-only slice(0,-1)): an assistant text
      // bubble is genuine between-tool NARRATION (→ collapse into Reasoning) IFF a tool call/result
      // occurs LATER in the same run; text with no tool after it is part of the ANSWER and stays
      // visible. This stops a multi-bubble answer (block-break / >5s gap split / the old 💬 ANSWER-
      // marked structured reply) from having all-but-the-last bubble hidden whenever the model dropped
      // the marker — the actual Bug A. With NO tools in the run, nothing collapses (genuine
      // chain-of-thought already lives in the separate thinking channel). Decision is the pure,
      // unit-tested narrationIndices(); see reply-grouping.ts + bible §5.8h.
      // DO NOT re-add an `isCurrentRun`/`streamMsgUid`-style guard here: it makes ALL prior bubbles
      // flash to final-answer style on each delta and snap back on each tool call (the "blinking chat
      // text" bug). Removed 2026-03-26 in 69693d3f61, again 2026-05-29. See bible §5.8.
      const textIdxSet = new Set(assistantTextIndices);
      const runKinds: RunMsgKind[] = [];
      for (let j = runStart; j < i; j++) {
        const c = Array.isArray(view[j].content) ? view[j].content : [];
        const firstText = c.find((b: Row) => b.type === "text");
        runKinds.push({
          isAssistantText: textIdxSet.has(j),
          spokenLine: textIdxSet.has(j) && opensSpokenLine(String(firstText?.text ?? "")),
          hasTool: c.some((b: Row) => b.type === "tool_use" || b.type === "tool_result"),
          // FORK 2026-08-16 — feeds the dominant-answer guard: the run's largest text bubble is
          // never collapsed. Measured necessity: a 4,898-char answer was being hidden behind the
          // reflection's 58-char "Memory written and indexed" receipt. See reply-grouping.ts.
          textLen: c
            .filter((b: Row) => b.type === "text")
            .reduce((n: number, b: Row) => n + String(b.text ?? "").trim().length, 0),
        });
      }
      // FORK 2026-11-13 (bug: a finished reply folded into "Reasoning" after a stop-check
      // send-back) — MARK THE ANSWER EACH SEND-BACK JUDGED. After a send-back the run goes on with
      // a tool call and a short result, so the answer the check judged is text with a tool after
      // it, and narrationIndices folds it unless it is the run's largest bubble. No row inside the
      // run marks the send-back, so its place is found by time, the way stop-bubble-placement.ts
      // places a check of an earlier turn: the judged step is the last one that began before the
      // check, when every step below it began after the check. A step is an answer bubble or a
      // tool row, never a thought or a TURN TIMING block. A stop check judges a finished answer,
      // so when that step is a tool row the rows' times are not the turn's own (a page that slept
      // through it and drew every row on waking, 2026-11-04) and nothing is marked: the run is
      // classified exactly as before. So is a run whose rows are not in the turn's order (a
      // gap-fill appended older rows below newer ones), a run in which no step began after the
      // check, and every run of a tab no check sent back.
      const rowAt = deps.rowStartedAt;
      if (rowAt) {
        for (const sentBackAt of sendBacks) {
          let judged = -1;
          let later = false;
          for (let k = 0; k < runKinds.length; k++) {
            if (!runKinds[k].isAssistantText && !runKinds[k].hasTool) {
              continue;
            }
            const row = view[runStart + k];
            const at = rowAt(row);
            // A served row with no time of its own is read at the moment this page loaded it.
            if (at === undefined || (at === row._arrivedAt && historyRowIdentity(row) !== null)) {
              continue;
            }
            if (at > sentBackAt) {
              if (judged < 0) {
                break; // the run began after the check
              }
              later = true;
            } else if (later) {
              judged = -1; // a step from before the check sits below one from after it
              break;
            } else {
              judged = k;
            }
          }
          const kind = later && judged >= 0 ? runKinds[judged] : undefined;
          if (kind && kind.isAssistantText && !kind.hasTool) {
            kind.sentBackAfter = true;
          }
        }
      }
      // FORK 2026-12-03 — a run folded as it grows is judged by position alone and gets no stamp: which of its texts is
      // the largest changes with every step, and that verdict belongs to the turn's end (below).
      if (deps.foldLive && i === view.length) {
        for (const rel of narrationIndices(runKinds.map((k) => ({ ...k, textLen: 0 })))) {
          thinkingSet.add(runStart + rel);
        }
        continue; // the last run: `i` is already at the end
      }
      // FORK 2026-08-05 (old messages were being rewritten) — FREEZE THE CLASSIFICATION. It used
      // to be recomputed from scratch on EVERY repaint, and `narrationIndices` demotes an assistant
      // text bubble as soon as a tool appears LATER in the run — so as `lastToolIdx` grew, text the
      // user was already reading as the ANSWER was retro-demoted into the collapsed group under
      // their eyes, and a bubble appended to the run later (an `appendTail`, a flushed queued
      // prompt) could re-shuffle a run that had been settled for an hour. Classify ONCE, at the
      // first repaint after the run has no `_temporary` members left, stamp `_narration` on every
      // member, and read the stamp from then on. What was shown as an answer stays an answer.
      // (The LIVE path below is unchanged on purpose: adding an `isCurrentRun` guard here is the
      // "blinking chat text" bug, removed twice already — see bible §5.8.)
      // FORK 2026-08-16 — an earlier cut of this fix looked at the run's BOUNDARY message to decide
      // whether a 🌿 reflection followed. That could never work: the stamp below is frozen at
      // main-turn end, when this run is still the LAST one in the view and the reflection has not
      // been appended yet. narrationIndices now decides from the run alone, with no lookahead.
      const runMsgs = view.slice(runStart, i) as Record<string, unknown>[];
      // FORK 2026-09-02 — same staleness question as the `isStreaming` gate below, and it has to be
      // asked here too or the fix is half a fix: `!some(_temporary)` is this freeze's "the turn has
      // ended" test, so a stranded temp ALSO blocks classification forever and the run never gets a
      // `_narration` stamp to read back. "No temps left" and "nothing is streaming" are both valid
      // proofs that the turn is over; accept either.
      const runSettled =
        !runMsgs.some((m) => m._temporary) || !(streamRunId !== null || streamMsgUid !== null);
      // FORK 2026-09-02 (thinking shown as final answers and all tool calls lumped
      // into one section, i.e. arrival order was not respected) — THE
      // FREEZE MUST BE ALL-OR-NOTHING PER RUN.
      //
      // Both gates used to ask `some(...)`, and that is the bug: ONE stamped message put the whole
      // run into read-back mode forever, while the read-back below only adds `_narration === true`
      // to `thinkingSet`. A member that arrived AFTER the stamp carries `undefined`, which is
      // neither true nor false — so it is never classified, falls through to the answer branch, and
      // renders as a final answer for the rest of the session. The run is then split by CLASS
      // rather than by time (all intermediates emitted first, all "answers" after), which is
      // exactly the destroyed chronology the owner diagnosed from the outside.
      //
      // Measured on this session's own transcript, run 68→278 (`agent:main:tinker:mtievarb`):
      // 210 messages — 86 tool, 63 thinking, 61 text — and the SERVED history is perfectly
      // interleaved (h T C h T C …). Running the real `narrationIndices` over it returns
      // **60 narration + exactly 1 answer**, and that one answer is the bubble opening `**Jarvis:**`
      // and closing with the html summary. The screen showed 61 answers and no narration, so the
      // data was right, the classifier was right, and only the stamp was wrong.
      //
      // So: stamp only when EVERY member can be stamped together, and treat a partially-stamped run
      // as stale — recompute rather than read half a verdict. This keeps the 2026-08-05 guarantee
      // (a run that was fully classified is never re-shuffled) while removing the state that made
      // "classified" and "unclassified" coexist inside one run.
      const stampedCount = runMsgs.filter((m) => m._narration !== undefined).length;
      const fullyStamped = runMsgs.length > 0 && stampedCount === runMsgs.length;
      if (!fullyStamped && runSettled) {
        const narration = new Set(narrationIndices(runKinds));
        for (let k = 0; k < runMsgs.length; k++) {
          runMsgs[k]._narration = narration.has(k);
        }
      } else if (fullyStamped) {
        // FORK 2026-11-13 — A SEND-BACK MAY ONLY LOWER A STAMP. The page can learn of one after
        // the freeze (on a reload the Amygdala's feed arrives after the history rows), and the
        // rule that reads it only reveals: what the check judged becomes an answer, and nothing
        // becomes narration. A run with no mark is read back exactly as it was stamped.
        // FORK 2026-11-28 — same lowering for the purple spoken line: a run stamped before the
        // rule existed shows it again.
        for (const k of [...sentBackAnswerIndices(runKinds), ...spokenLineIndices(runKinds)]) {
          if (runMsgs[k]._narration === true) {
            runMsgs[k]._narration = false;
          }
        }
      }
      // Re-read: the block above may have just completed the stamp. Anything short of a COMPLETE
      // stamp falls back to classifying this repaint from the run itself, so no member is ever left
      // unclassified — the failure mode above cannot recur even if a new growth path appears.
      if (runMsgs.length > 0 && runMsgs.every((m) => m._narration !== undefined)) {
        for (let k = 0; k < runMsgs.length; k++) {
          if (runMsgs[k]._narration === true) {
            thinkingSet.add(runStart + k);
          }
        }
      } else {
        for (const rel of narrationIndices(runKinds)) {
          thinkingSet.add(runStart + rel);
        }
      }
      runStart = i + 1;
    }
  }
  // Build a global tool result map: tool_use_id → { content, isError, name }
  // so tool_use blocks can find their paired results even across messages.
  let workerIndex: Map<string, AreaTicket> | undefined;
  const globalResultMap: ToolResultMap = new Map();
  const globalToolNames: ToolNameMap = new Map();
  for (const m of view) {
    const c = Array.isArray(m.content) ? m.content : [];
    for (const b of c) {
      if (b.type === "tool_result") {
        const rt = typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "");
        globalResultMap.set(b.tool_use_id ?? "", { content: rt, isError: b.is_error === true });
      }
      if (b.type === "tool_use") {
        globalToolNames.set(b.id ?? "", { name: b.name, input: b.input ?? {} });
      }
    }
  }
  const jobTrails = deps.jobTrails?.() ?? [];
  const placedTrails = new Set<string>();
  // Render messages grouped by run. In completed runs, intermediate messages
  // (thinking + tool calls + system) collapse into an expandable reasoning group.
  {
    let runStart = 0;
    /** The model the previous run's rail resolved to (chat-rail.ts answeringModel, step 3). */
    let prevRailModel: RailModel | null = null;
    // FORK 2026-12-06 (report acts) — the first unit of the row that opens the next run, so a folded report takes it.
    const rep = deps.reports;
    let openerUnitIdx = -1;
    /** The unit key of the first of those rows (several agent rows in a row open one exchange). */
    let openerUnitKey = "";
    // FORK 2026-12-17 (mega-chat subjects) — each exchange as a span of units, for regroupSubjects after the loop.
    const exchanges: SubjectExchange[] = [];
    // FORK 2026-12-28 (unsorted wakes): a ticket's latest topic in this chat so far, for its next untagged wake.
    // ticket key -> its latest topic; topic id -> closed by its latest own mark (`final`), in page order, whoever wrote
    // it: a guess never reopens a closed topic (subject-groups.ts topicClosed reads the topic's last exchange)
    const wakeTopics = new Map<string, string>();
    const closedTopics = new Map<string, boolean>();
    for (let i = 0; i <= view.length; i++) {
      const isUserOrEnd = i === view.length || isRunBoundary(view[i]);
      if (!isUserOrEnd) {
        continue;
      }

      // Collect intermediate (collapsed) vs answer (visible) bubbles in this run.
      // FORK 2026-06-19 (bug A): the run can now have MULTIPLE answer bubbles — every assistant text
      // bubble NOT classified as between-tool narration (thinkingSet) is part of the answer and is
      // rendered visibly, in order. Previously only a single `finalIdx` survived and earlier answer
      // bubbles were demoted into the collapsed group, which hid real answer content.
      const runEnd = i; // exclusive
      const intermediateIndices: number[] = [];
      const answerIndices: number[] = [];
      /** TURN TIMING blocks: never folded, painted where they were written (see below). */
      const timingIndices: number[] = [];

      for (let j = runStart; j < runEnd; j++) {
        const m = view[j];
        if (thinkingSet.has(j)) {
          intermediateIndices.push(j);
          continue;
        }
        // FORK 2026-07-26 (thinking never collapsed): reasoning bubbles are BY
        // DEFINITION intermediate. They are force-excluded from thinkingSet (the
        // narration classifier) to keep them out of the §5.8 flicker path — but
        // that exclusion left them falling through to the hasText test below, and
        // normalizeHistoryRenderBlocks rewrites a persisted `thinking` block into a
        // `text` block, so every reloaded thinking message classified as ANSWER and
        // rendered as a full visible bubble that no "▸ Reasoning" group ever folded.
        // Classify here (NOT via thinkingSet) so the flicker guard stays intact.
        if ((m as any)._isReasoning) {
          intermediateIndices.push(j);
          continue;
        }
        // FORK 2026-10-05: the TURN TIMING box vanished once the answer arrived. It must stay where
        // it was: the chat behaves like a long sheet of paper where written things may expand and
        // contract but never disappear. SUPERSEDES the 2026-08-24 fold ("The timing list
        // should also fold into the reasoning whenever the turn ends"): classified intermediate,
        // the block went into the hidden "▸ Reasoning" group the moment the answer settled, which
        // is exactly when it was asked to be read. Measured on the live page: 59 of 64 blocks sat
        // inside a hidden group. It is now neither intermediate nor answer. It is its own unit, at
        // the place it was written, and only its stage breakdowns fold (app.ts applyAutoDisclosure).
        // Still classified HERE rather than via thinkingSet, which feeds the §5.8 flicker guard.
        if ((m as any)._isPhaseTiming) {
          timingIndices.push(j);
          continue;
        }
        const role = (m.role ?? "").toLowerCase();
        if (role === "assistant") {
          // A tool-only assistant message (no text) is intermediate; a text bubble is answer.
          const c = Array.isArray(m.content) ? m.content : [];
          const hasText = c.some((b: Row) => b.type === "text" && (b.text ?? "").trim());
          const plainText = typeof m.content === "string" && (m.content as string).trim();
          if (!hasText && !plainText) {
            intermediateIndices.push(j);
          } else {
            answerIndices.push(j);
          }
        } else {
          // user tool_result messages, system messages — intermediate
          intermediateIndices.push(j);
        }
      }

      // FORK 2026-12-03 — the run a turn is writing, with `foldLive`: every step goes in the group but the newest text and
      // a tool that failed after it. A row that is not the model's work (a notice) is never folded while it is news.
      const live = deps.foldLive === true && i === view.length && tailIsLive;
      const blocksOf = (j: number): Row[] =>
        Array.isArray(view[j].content) ? view[j].content : [];
      const isThought = (j: number) => thinkingSet.has(j) || view[j]._isReasoning === true;
      const newestText = live
        ? Math.max(answerIndices.at(-1) ?? -1, intermediateIndices.findLast(isThought) ?? -1)
        : -1;
      const foldedLive = (j: number) => {
        if (isThought(j)) {
          return j !== newestText;
        }
        const tools = blocksOf(j).filter((b) => b.type === "tool_use" || b.type === "tool_result");
        const failed = tools.some((b) => globalResultMap.get(b.id ?? "")?.isError);
        return tools.length > 0 && !(failed && newestText >= 0 && j > newestText);
      };
      const foldedIndices = live ? intermediateIndices.filter(foldedLive) : intermediateIndices;

      // Count tool_use blocks only in intermediates (not the final answer)
      let toolCount = 0;
      for (const j of foldedIndices) {
        const tc = Array.isArray(view[j].content) ? view[j].content : [];
        for (const b of tc) {
          if (b.type === "tool_use") {
            toolCount++;
          }
        }
      }

      // Determine if this run is still streaming (has temporary messages)
      // FORK 2026-09-02 (much of the reasoning failed to collapse) — A
      // `_temporary` FLAG MUST NOT OUTLIVE THE STREAM THAT SET IT. This test used to read the flag
      // alone, so ONE stale temp pinned a long-settled run to `isStreaming` FOREVER and the flat
      // branch below rendered every narration bubble as an answer, permanently. Nothing ever
      // re-collapsed it: the `_narration` freeze is gated on the same flag, so the run could not
      // even be classified. Measured on this session's own transcript (`agent:main:tinker:mtievarb`,
      // the run ending in the 3,941-char answer): replaying narrationIndices over the served history
      // classifies 229 intermediates / 2 answers — a clean collapse — while the rendered DOM shows
      // ~30 loose `msg assistant` bubbles and NO `reasoning-group`. `isStreaming` is the only gate
      // between those two facts.
      //
      // Two ways a temp gets stranded, both of which end at a runId that will never come back:
      // `ownsTempMsg` only promotes a temp whose `_runId` matches the FINAL's run, and the frozen-
      // reasoning loop only clears one whose `_reasoningRunId` matches. A history reload assigns
      // `messages = incoming` and destroys every `_runId` stamp, while `_isReasoning` IS in
      // msg-order's CLIENT_ONLY_FLAGS and `_temporary` is NOT — so a live reasoning bubble is
      // preserved verbatim, `_temporary` and all, and no later run can ever claim it.
      //
      // The honest question is not "does this run hold a temp" but "is anything actually streaming
      // right now". When no run is live, a leftover temp is stale by construction. During a live
      // turn `streamRunId`/`streamMsgUid` are set, so the live path is bit-for-bit unchanged — this
      // is NOT the `isCurrentRun` guard that caused the blinking-chat-text bug twice (that one sat
      // in the narration CLASSIFIER; this one only answers "has the turn ended").
      const liveStreamActive = streamRunId !== null || streamMsgUid !== null;
      const hasTemporaries =
        liveStreamActive && intermediateIndices.some((j) => view[j]._temporary);
      const isStreaming = hasTemporaries || (i === view.length && streamMsgUid !== null);

      // FORK 2026-12-06 (report acts) — is this exchange a complete REPORT? Its opening row is a prompt (his, an agent's
      // or the system's: opensAnswerWithActs, since 2026-12-11), it has an answer, and that answer
      // is complete: nothing streams in it, and the chat's turn is not still going (the last run).
      const opener = runStart > 0 ? view[runStart - 1] : null;
      const finished = !isStreaming && !(i === view.length && (tailInFlight || live));
      const hidden = new Set<number>();
      if (rep && finished) {
        for (const j of answerIndices) {
          const fold = notices?.get(j);
          if (fold && fold.last !== j && !expandedTools.has(fold.id)) hidden.add(j);
        }
        if (
          answerIndices.some((j) => rowText(view[j]).includes("NO_REPLY")) &&
          answerIndices.every((j) => blocksOf(j).every((b) => b.type === "text"))
        ) {
          const source = answerIndices.map((j) => rowText(rowWithoutSubject(view[j]))).join("\n\n");
          const purposes: string[] = [];
          for (let j = runStart; j < runEnd; j++) {
            for (const b of blocksOf(j)) {
              if (b.type === "tool_use" && typeof b._purpose === "string")
                purposes.push(b._purpose);
            }
          }
          if (silentReport(source, purposes)) for (const j of answerIndices) hidden.add(j);
        }
        if (hidden.size) {
          for (let k = answerIndices.length - 1; k >= 0; k--) {
            if (hidden.has(answerIndices[k])) answerIndices.splice(k, 1);
          }
        }
      }
      let report: ReportFound | null = null;
      if (
        rep &&
        opener &&
        openerUnitIdx >= 0 &&
        answerIndices.length > 0 &&
        finished &&
        opensAnswerWithActs(opener, extractUserText)
      ) {
        const source = answerIndices.map((j) => rowText(rowWithoutSubject(view[j]))).join("\n\n");
        const key = reportKey(source);
        if (key) {
          const last = view[answerIndices[answerIndices.length - 1]];
          const openerText = extractUserText(opener) ?? "";
          // FORK 2026-12-06 (report acts, round 2): a wake's task line is the gist; a butler's mark brings its reason.
          const task = reportTask(openerText);
          const mark = rep.marks?.get(key);
          report = {
            key,
            source,
            openerUnit: openerUnitKey,
            openerText,
            task,
            // FORK 2026-12-06 (report open, round 3): Full answer only for one of the area's own tickets.
            ticket: rep.tickets?.length
              ? reportTicketOf(openerText, rep.tickets, rep.keysMatch ?? ((a, b) => a === b))
              : "",
            title: task || reportTitle(source),
            from: reportFrom(openerText),
            time: reportTime(historyRowTime(last)),
            folded: rep.readKeys.has(key),
            answerUnit: chatRowKey(view[answerIndices[0]], answerIndices[0]),
            ...(rep.receipts ? { receipt: shownReceipt(rep.receipts.get(key), mark) } : {}),
            ...(mark?.by === "butler" && mark.why
              ? { why: mark.why, ...(mark.note ? { note: mark.note } : {}) }
              : {}),
          };
        }
      }

      // FORK 2026-12-17 (mega-chat subjects) — the subject this exchange's answer names on its last line, and whether
      // that answer is complete (the report test above, less the key): only a complete final closes a cycle.
      // FORK 2026-12-18 (topic blocks): an answer with no mark takes its topic from the area's backfill map, by the row
      // that opened the exchange (never `final`: only the butler's own mark closes a topic).
      const backfilled = (): SubjectMark | null => {
        const id = opener ? historyRowIdentity(opener) : null;
        const t = id ? rep?.topicMap?.get(id) : undefined;
        return t ? { id: t, final: false } : null;
      };
      // FORK 2026-12-28 (unsorted wakes, owner 07:09): a wake the butler did not tag (a NO_REPLY can carry no line)
      // stands in the topic it serves: its ticket's latest topic in this chat, else the ticket's one card on the board,
      // else, for an Auto-remind fire, the Auto-remind block. A row that joins several tickets' wakes names none.
      // inferWakeTopics (subject-groups.ts) then tries the ticket's first later topic for what is still untagged.
      const ownerOpener =
        !!rep && !!opener && promptAuthorOf(opener, extractUserText)?.by === "owner";
      const wakeText = rep && opener && !ownerOpener ? (extractUserText(opener) ?? "") : "";
      const wakeFrom = wakeText ? soleTicketKey(wakeText) : "";
      const reminder = REMINDER_LINE_RE.test(wakeText);
      // `answer`: a complete answer is never guessed into a topic closed with `final` (it stays Unsorted, in view); a
      // silent row may still go home there, which reopens nothing.
      const topicOfTicket = (k: string): string | undefined =>
        wakeTopics.get(k) ?? rep?.ticketTopics?.get(k);
      const open = (id: string | undefined, answer: boolean) =>
        id && answer && closedTopics.get(id) ? undefined : id;
      // FORK 2026-12-28 (joined wakes): a row of several tickets' wakes goes to a topic only when every one of its
      // tickets that has a topic has the same one; never to the first ticket's topic over another's.
      const joinedTopic = (): string | undefined => {
        const known = new Set(
          ticketKeysOf(wakeText)
            .map(topicOfTicket)
            .filter((t): t is string => !!t),
        );
        return known.size === 1 ? [...known][0] : undefined;
      };
      const placed = (answer = true): SubjectMark | null => {
        const id =
          open(wakeFrom ? topicOfTicket(wakeFrom) : wakeText ? joinedTopic() : undefined, answer) ??
          (reminder ? AUTOREMIND_ID : undefined);
        return id ? { id, final: false } : null;
      };
      const aliased = (m: SubjectMark | null): SubjectMark | null => {
        const alias = m ? rep?.topicAlias?.get(m.id) : undefined;
        return m && alias ? { ...m, id: alias } : m;
      };
      const mark =
        rep && answerIndices.length > 0
          ? (aliased(rowSubject(view[answerIndices[answerIndices.length - 1]]) ?? backfilled()) ??
            (finished ? placed() : null))
          : null;
      const complete = answerIndices.length > 0 && finished;

      // FORK 2026-08-24 (Fractal pass timings show only when Fractal is expanded) — IS THIS RUN THE REFLECTION PASS?
      //
      // The reflection is a separate run on the SAME session key, and `isRunBoundary` makes its
      // 🌿 bubble the boundary that closes this run. So a run whose boundary is a fractal section
      // IS the reflection, and everything in it — in practice, only its timing block — belongs to
      // the reflection rather than to the conversation. Before this it rendered as loose rows at
      // the very bottom of the chat, under the answer, which is the "crawl to the end" report.
      //
      // Structural, not a runId join: answer bubbles carry no runId in the DOM (see the fractal
      // anchor note), so position is the only signal that survives a reload.
      const boundaryMsg = i < view.length ? (view[i] as Record<string, unknown>) : null;
      const boundaryContent = Array.isArray(boundaryMsg?.content)
        ? (boundaryMsg?.content as Array<Record<string, unknown>>)
        : [];
      const boundaryText = String(
        boundaryContent.find((b) => b?.type === "text" && b?.text)?.text ??
          (typeof boundaryMsg?.content === "string" ? boundaryMsg.content : ""),
      );
      const fractalGraftUid =
        boundaryMsg && isFractalSectionText(boundaryText) ? String(boundaryMsg._uid ?? "") : "";
      // FORK 2026-10-05 — THE TURN'S OWN BLOCK NEVER LEAVES. The note above assumed a run closed by
      // a 🌿 section holds only the reflection's rows. It does not: the reflection has no prompt of
      // its own, so the run is the WHOLE turn, prompt to 🌿, and the turn's own TURN TIMING block
      // sits at its top. Both signals below then grafted it into the collapsed 🌿 section, the
      // second when the 🌿 text streams in the turn's own run and stamps `_fractalPass` on every
      // block of that runId. A reflection's block is written after the answer it reflects on; a
      // block written before the run's first answer is the turn's own, and stays where it is.
      const firstAnswerIdx = answerIndices.length > 0 ? answerIndices[0] : runEnd;
      // Renders one message, wrapping a REFLECTION's timing block in a marker the post-render
      // pass moves into the 🌿 section's body. A wrapper rather than a render-time nesting
      // because the section is emitted AFTER this run, as its boundary — there is no string to
      // nest into yet. Same graft discipline as the level-3 expander.
      const renderRunMsg = (j: number, thinking: boolean, structured = false): string => {
        const out = settled(
          j,
          renderMsg(view[j], j, thinking, globalResultMap, globalToolNames, structured),
        );
        const fold = notices?.get(j);
        if (fold?.last === j) {
          return (
            out +
            `<button type="button" class="subject-bar" data-tid="${esc(fold.id)}" aria-expanded="${expandedTools.has(fold.id)}">×${fold.count}</button>`
          );
        }
        const m = view[j] as Record<string, unknown>;
        if (!m?._isPhaseTiming || j < firstAnswerIdx) {
          return out;
        }
        // Two independent ways to know this block is a reflection's, because the two events
        // arrive in either order: `_fractalPass` is stamped by runId the moment the lane's text
        // identifies it (which can be AFTER the block was built, and can put the block in the
        // main run), and the boundary test catches the case where the 🌿 section is already the
        // run's terminator. An empty uid means "the next section, wherever it is".
        if (m._fractalPass === true) {
          return `<div class="mpg-graft" data-phase-graft-into="${esc(fractalGraftUid)}">${out}</div>`;
        }
        return fractalGraftUid
          ? `<div class="mpg-graft" data-phase-graft-into="${esc(fractalGraftUid)}">${out}</div>`
          : out;
      };

      // Render the run
      const runFirstUnit = units.length;
      if (
        live
          ? foldedIndices.length > 0
          : intermediateIndices.length > 0 && answerIndices.length > 0 && !isStreaming
      ) {
        // Completed run with intermediates — wrap in collapsible group
        // FORK 2026-08-05 — the group id used to be the ARRAY ORDINAL of its first intermediate
        // (`rg-${index}`), so any push, splice or removal RENAMED the group and silently handed the
        // user's open/closed state to a DIFFERENT group. Key it on the anchor's stable `_uid`.
        const groupAnchor = view[intermediateIndices[0]] as Record<string, unknown>;
        const groupId = `rg-${(groupAnchor._uid as string | undefined) ?? intermediateIndices[0]}`;
        // FORK 2026-10-05 — a TURN TIMING block written before the group's first row stays above
        // the group; any other comes after it, in row order among the answers. That is the place it
        // held while the run was flat, less the rows the group now folds.
        for (const j of timingIndices) {
          if (j < intermediateIndices[0]) {
            units.push({ key: chatRowKey(view[j], j), html: renderRunMsg(j, false) });
          }
        }
        // The members are rendered BEFORE the open/closed decision: the hook reads what they show,
        // so only rows the owner opened are still open here. (A TURN TIMING block is no longer a
        // member; rendering it above, outside the group, retires its own automatic disclosure at
        // turn end, app.ts applyAutoDisclosure.)
        let inner = "";
        for (const j of foldedIndices) {
          inner += renderRunMsg(j, thinkingSet.has(j));
        }
        const expanded =
          expandedTools.has(groupId) || (deps.openGroupOnForm?.(groupId, inner) ?? false);
        // FORK 2026-07-26: count reasoning bubbles too — they are intermediates via
        // the _isReasoning branch above, not via thinkingSet, so a thinking-only run
        // used to render a bare, countless "▸ Reasoning" header.
        const stepCount = foldedIndices.filter(
          (j) => thinkingSet.has(j) || (view[j] as any)._isReasoning,
        ).length;
        const chevron = expanded ? "▾" : "▸";
        const stepLabel = stepCount > 0 ? `${stepCount} step${stepCount !== 1 ? "s" : ""}` : "";
        const toolLabel =
          toolCount > 0 ? `${toolCount} tool call${toolCount !== 1 ? "s" : ""}` : "";
        // FORK 2026-10-05 — the "⏱ span" this header carried since 2026-08-24 is gone with the fold
        // that needed it: the TURN TIMING block is no longer inside the group, so its span is on
        // screen in the block's own header, above.
        const parts = [stepLabel, toolLabel].filter(Boolean).join(", ");
        const summary = parts ? `Reasoning (${parts})` : "Reasoning";

        // The group is ONE keyed unit: its wrapper holds many rows, so no row inside it can be
        // a unit of its own.
        let g = `<div class="reasoning-group">`;
        g += `<div class="reasoning-header" data-tid="${groupId}">${chevron} ${summary}</div>`;
        // FORK 2026-08-05 — THE SINGLE MOST IMPORTANT LINE OF THIS FIX. The collapsed branch used to
        // emit its intermediates ONLY when the group was expanded (`if (expanded)`), so the instant
        // a turn ended, every narration bubble and every tool row the user had already read was
        // GENUINELY GONE FROM THE DOCUMENT: Ctrl-F could not find it, a screen reader could not
        // reach it, "select all + copy" did not copy it. That is a DELETION, not a compaction, and
        // it is the mechanism behind "others disappear". Emit them ALWAYS and hide the container
        // with the `hidden` attribute (see `.reasoning-content[hidden]` in base.css) — the change of
        // APPEARANCE the owner explicitly allowed, with nothing removed from the page.
        g += `<div class="reasoning-content"${expanded ? "" : " hidden"}>`;
        g += inner;
        g += `</div>`;
        g += `</div>`;
        units.push({ key: `g:${chatRowKey(groupAnchor, intermediateIndices[0])}`, html: g });
        // FORK 2026-10-21 — the fold hides its rows; an ask-session card among them is drawn under it instead (it is
        // drawn in place, inside the group, once the group is open, so the card is on screen exactly once).
        if (!expanded && deps.askCardsInFold) {
          const cards = deps.askCardsInFold(
            foldedIndices.map((j) => view[j]),
            globalResultMap,
          );
          if (cards) {
            units.push({
              key: `ask:${chatRowKey(groupAnchor, intermediateIndices[0])}`,
              html: cards,
            });
          }
        }
        // FORK 2026-06-19 (bug A): render EVERY answer bubble (all visible text after the last tool),
        // in order — not just a single final bubble.
        // FORK 2026-08-09: this run just emitted a structural "▸ Reasoning" group above, so its
        // intermediates are already folded and these bubbles are the answer itself. Pass
        // hasStructuredReasoning=true so the text-heuristic splitter does NOT re-cut them —
        // compaction happens once, at turn end, over CLASSIFIED steps, never over the reply.
        const later = timingIndices.filter((j) => j > intermediateIndices[0]);
        // Live, the steps still in view are among them, drawn as they are in a flat run.
        const inView = live ? intermediateIndices.filter((j) => !foldedIndices.includes(j)) : [];
        for (const j of [...answerIndices, ...later, ...inView].sort((x, y) => x - y)) {
          const isAnswer = answerIndices.includes(j);
          units.push({
            key: chatRowKey(view[j], j),
            html: renderRunMsg(j, thinkingSet.has(j), isAnswer),
          });
        }
      } else {
        // Streaming run or no intermediates — render flat
        for (let j = runStart; j < runEnd; j++) {
          if (!hidden.has(j))
            units.push({ key: chatRowKey(view[j], j), html: renderRunMsg(j, thinkingSet.has(j)) });
        }
      }

      // FORK 2026-12-17 (mega-chat subjects) — the subject's chip on the answer (its first row, before the rail wraps
      // it, so the chip sits inside the run's line) and on the row that opened the exchange.
      // FORK 2026-12-18 (subjects weave): a SLOT for each chip, written by fillSubjectChips once the whole feed is
      // known (open subject, unread row, focus). A tagged exchange is always pushed below in this same pass (a run
      // with an answer never joins the next one), so its index is exchanges.length now.
      if (mark) {
        const slot = exchanges.length;
        const firstKey = chatRowKey(view[answerIndices[0]], answerIndices[0]);
        for (let u = runFirstUnit; u < units.length; u++) {
          if (units[u].key === firstKey) {
            units[u] = {
              key: firstKey,
              html: subjectChipSlot(slot, "answer") + units[u].html,
            };
            break;
          }
        }
        if (opener && openerUnitIdx >= 0 && opensAnswerWithActs(opener, extractUserText)) {
          const ou = units[openerUnitIdx];
          units[openerUnitIdx] = {
            key: ou.key,
            html: subjectChipSlot(slot, "prompt") + ou.html,
          };
        }
      }

      // FORK 2026-12-06 (report acts) — Read and Discuss under the report's answer, a unit of their own right after its
      // last answer row, so the answer's HTML stays as renderMsg wrote it; inside the run, so the rail runs beside it.
      // Like the report controls, put links after the last bubble, inside any topic/report fold.
      let workers = "";
      if (complete && rep?.workers) {
        const keys = [...(mark ? (rep.workers.subjects.get(mark.id) ?? []) : [])];
        for (let j = runStart; j < runEnd; j++) {
          if (view[j].role !== "assistant") continue;
          for (const b of blocksOf(j)) {
            if (
              b.type === "tool_use" &&
              (b.name === "exec" || b.name === "Bash") &&
              typeof b.input?.command === "string" &&
              !globalResultMap.get(b.id)?.isError
            ) {
              keys.push(
                ...sentWorkers(
                  b.input.command,
                  rep.workers.root,
                  globalResultMap.get(b.id)?.content,
                ),
              );
            }
          }
        }
        if (keys.length) {
          workerIndex ??= new Map(rep.tickets?.map((t) => [canonSessionKey(t.key), t]));
          const last = answerIndices[answerIndices.length - 1];
          const fold = `answer-workers:${encodeURIComponent(chatRowKey(view[last], last))}`;
          workers = answerWorkersHtml(keys, workerIndex, fold, expandedTools.has(fold), esc);
        }
      }
      if (workers || (report && !report.folded)) {
        const lastIdx = answerIndices[answerIndices.length - 1];
        const lastKey = chatRowKey(view[lastIdx], lastIdx);
        let at = units.length;
        for (let u = units.length - 1; u >= runFirstUnit; u--) {
          if (units[u].key === lastKey) {
            at = u + 1;
            break;
          }
        }
        if (workers) units.splice(at++, 0, { key: `answer-workers:${lastKey}`, html: workers });
        if (report && !report.folded)
          units.splice(at, 0, {
            key: `report-acts:${lastKey}`,
            html: reportActsHtml(
              report.key,
              rep?.errors?.get(report.key),
              esc,
              report.ticket,
              report.receipt,
            ),
          });
      }

      // FORK 2026-10-01 — the answering model's rail: each of the run's units carries its
      // own stretch of the line, and the logos are units of their own before and after the run, so
      // no unit's markup depends on what follows it (chat-rail.ts). It closes before the amygdala's
      // cards and never reaches the prompt below: those are not the model's answer.
      // FORK 2026-10-06 (no agent line next to TURN TIMING, since no agent computes that part)
      // — nor does it reach a TURN
      // TIMING block. The block is the browser's and the gateway's measurement of the turn, written
      // before any model is chosen; the model wrote none of it. The rail wraps only the units a model
      // wrote, its logos bracket the first and last of them, and a run that holds nothing else (the
      // seconds before Thalamus picks) gets no rail at all. A block between two such units leaves a
      // gap in the line rather than a line beside it.
      const timingKeys = new Set(timingIndices.map((j) => chatRowKey(view[j], j)));
      const railedAt: number[] = [];
      for (let u = runFirstUnit; u < units.length; u++) {
        if (units[u].html.trim() !== "" && !timingKeys.has(units[u].key)) {
          railedAt.push(u);
        }
      }
      const railed: { rail: ChatRail; model: RailModel | null } | null =
        deps.runRail && railedAt.length > 0
          ? deps.runRail(
              view.slice(runStart, runEnd),
              prevRailModel,
              i === view.length && tailIsLive,
              runStart > 0 ? view[runStart - 1] : null,
            )
          : null;
      if (railed) {
        // A pending rail names no model, so the next run cannot inherit one from it.
        if (railed.model) {
          prevRailModel = railed.model;
        }
        for (const u of railedAt) {
          units[u] = { key: units[u].key, html: railSegmentHtml(units[u].html, railed.rail) };
        }
        const anchor = chatRowKey(view[runStart], runStart);
        // The end cap first: inserting it does not move the index the start cap goes to.
        units.splice(railedAt[railedAt.length - 1] + 1, 0, {
          key: `rail-end:${anchor}`,
          html: railCapHtml(railed.rail, "end"),
        });
        units.splice(railedAt[0], 0, {
          key: `rail-start:${anchor}`,
          html: railCapHtml(railed.rail, "start"),
        });
      }

      // FORK 2026-10-09 — the background Fractal's card sits right under the run it reflects on.
      if (deps.fractalAfterRun && runStart > 0) {
        const card = deps.fractalAfterRun(view[runStart - 1]);
        if (card) {
          units.push({
            key: `fractal:${chatRowKey(view[runStart - 1], runStart - 1)}`,
            html: card,
          });
        }
      }

      // The amygdala's Jev window and cards close the run they judged (design doc §9); "" draws nothing.
      if (deps.amygdalaAfterRun) {
        const runPrompt = runStart > 0 ? view[runStart - 1] : null;
        const runEndPrompt = i < view.length ? view[i] : null;
        const rowAt = deps.rowStartedAt;
        // The answers a stop check can have judged: assistant text rows, never a thought or a TURN TIMING block.
        const stopRows = view
          .map((m, j) => ({ m, j }))
          .slice(runStart, runEnd)
          .filter(
            ({ m }) =>
              (m as { role?: unknown }).role === "assistant" &&
              !m._isReasoning &&
              !m._isPhaseTiming,
          )
          .map(({ m, j }) => ({ key: chatRowKey(m, j), at: rowAt?.(m) }));
        const stopList = deps.amygdalaStopBubbles?.(runPrompt, runEndPrompt) ?? [];
        const placed = rowAt
          ? placeStopBubbles(
              units,
              stopRows,
              stopList,
              (b) => ({
                key: `${b.seam === "prompt" ? "amy-prompt" : "amy-stop"}:${b.key}`,
                html: b.html,
              }),
              runFirstUnit,
            )
          : undefined;
        // Diagnostic (bug stop-bubble-history-row): a stop bubble left for the closing block says why.
        if (stopRows.length > 0 && stopList.some((b) => !placed?.has(b.key))) {
          console.warn("[stop-bubble] unplaced", {
            bubbles: stopList.map((b) => ({ key: b.key, ts: b.ts, placed: placed?.has(b.key) })),
            rows: stopRows,
            unitKeys: units.map((u) => u.key),
          });
        }
        const amy = deps.amygdalaAfterRun(runPrompt, runEndPrompt, placed);
        if (amy) {
          units.push({
            key: `amy:${runStart > 0 ? chatRowKey(view[runStart - 1], runStart - 1) : "start"}`,
            html: amy,
          });
        }
      }

      // FORK 2026-11-14 — a finished job's trail closes the run that was going on when the job ended.
      if (jobTrails.length > 0 && deps.rowStartedAt) {
        const from = runStart > 0 ? deps.rowStartedAt(view[runStart - 1]) : -Infinity;
        const to = i < view.length ? deps.rowStartedAt(view[i]) : Infinity;
        if (typeof from === "number" && typeof to === "number") {
          for (const t of jobTrails) {
            if (t.at !== null && !placedTrails.has(t.key) && t.at >= from && t.at < to) {
              units.push({ key: t.key, html: t.html });
              placedTrails.add(t.key);
            }
          }
        }
      }

      // FORK 2026-12-06 (report acts) — tell the page what this exchange is (its taps and the seen rule read it), and
      // fold a report he marked Read: its opening row and everything it drew become one unit, the line on top and the
      // rest kept hidden under it.
      // Two agent rows back to back (the gateway delivered two wakes while the butler was busy): the first opens no
      // exchange of its own; it folds with the report that answers both, and is no exchange for the seen rule.
      const joinsNext =
        !!rep &&
        runStart === i &&
        i < view.length &&
        !!opener &&
        isReportOpener(opener, extractUserText) &&
        isReportOpener(view[i], extractUserText);
      if (rep && !joinsNext && (opener || answerIndices.length > 0)) {
        const lastRow =
          answerIndices.length > 0 ? view[answerIndices[answerIndices.length - 1]] : opener;
        const at = historyRowTime(lastRow) ?? undefined;
        rep.seen?.(report ? { report: report.key, at, found: report } : { report: null, at });
        // FORK 2026-12-25 (butler decision 22:13): a butler's `report collapse` waits while that answer is on his
        // screen; his own Dismiss folds at once.
        if (
          report?.folded &&
          rep.marks?.get(report.key)?.by === "butler" &&
          units.slice(openerUnitIdx).some((u) => rep.onScreen?.has(u.key))
        ) {
          report.folded = false;
        }
        if (report?.folded) {
          const inner = units
            .slice(openerUnitIdx)
            .map((u) => u.html)
            .join("");
          units.splice(openerUnitIdx, units.length - openerUnitIdx, {
            key: `report:${report.openerUnit}`,
            html: reportFoldHtml(report.key, report, inner, rep.errors?.get(report.key), esc),
          });
        }
        const hasOpener = !!opener && openerUnitIdx >= 0;
        const settled = answerIndices.length === 0 && finished;
        const home = settled ? ((aliased(backfilled()) ?? placed(false))?.id ?? null) : null;
        const topic = mark?.id ?? home;
        if (wakeFrom && topic) {
          wakeTopics.set(wakeFrom, topic);
        }
        if (mark) {
          closedTopics.set(mark.id, mark.final);
        }
        exchanges.push({
          start: hasOpener ? openerUnitIdx : runFirstUnit,
          end: units.length,
          opener: hasOpener,
          owner: ownerOpener,
          mark,
          ...(wakeFrom ? { from: wakeFrom } : {}),
          ...(reminder ? { reminder: true } : {}),
          complete,
          // FORK 2026-12-21: its turn ended with no answer (a wake with nothing to say). It is not a run being written.
          ...(settled ? { settled: true, home } : {}),
          answers: answerIndices.length,
          report,
          // FORK 2026-12-18 (subjects weave, never miss): its time and his receipt, for the unread of its subject.
          ...(at !== undefined ? { at } : {}),
          ...(report && (report.folded || report.receipt)
            ? { receipt: report.folded ? "read" : report.receipt }
            : {}),
        });
      }

      // Render the user message that ends this run (if not end-of-array)
      if (!joinsNext) {
        openerUnitIdx = units.length;
        openerUnitKey = i < view.length ? chatRowKey(view[i], i) : "";
      }
      if (i < view.length) {
        let b = renderMsg(view[i], i, false, globalResultMap, globalToolNames);
        // FORK 2026-09-02: skill chips ride under the prompt that used them, same as the recipe
        // chip. Producer is a tool_use `read` of …/skills/<name>/SKILL.md in the following run.
        b += deps.skillNoticesHtmlAfter(view, i, isRunBoundary);
        units.push({ key: chatRowKey(view[i], i), html: b });
      }
      runStart = i + 1;
    }
    // FORK 2026-12-17 (mega-chat subjects) — a subject's final answer gathers its cycle: his prompt, one folded bar,
    // the result; dismissed, one faint line (subject-groups.ts). Nothing tagged: the units stay exactly as built.
    // FORK 2026-12-18 (topic gather): the subject in focus is gathered at the bottom, a dismissed one is one line;
    // FORK 2026-12-18 (subjects weave): an open subject he folded
    // is one bar, every chip slot is written, the focus line goes on top, and the page learns each subject's state.
    const focus = rep?.focus ?? null;
    if (rep && exchanges.length > 0) {
      // FORK 2026-12-28 (unsorted wakes): a wake with no topic line takes the topic it serves (subject-groups.ts).
      const placed = inferWakeTopics(exchanges, rep.ticketTopics);
      exchanges.splice(0, exchanges.length, ...placed);
      // FORK 2026-12-18 (topic blocks, owner 17:01): one block per topic, bare minimum in view (subject-groups.ts).
      // If the board joins two topics after history was drawn, the joined topic
      // inherits both opening times. An explicit Dismiss still wins in topicBlocks.
      const reopened = new Map(rep.reopenedSubjects);
      for (const [from, to] of rep.topicAlias ?? []) {
        const opened = rep.reopenedSubjects?.get(from);
        if (opened && opened > (reopened.get(to) ?? 0)) reopened.set(to, opened);
      }
      const regrouped = topicBlocks(
        units,
        exchanges,
        rep.subjects,
        expandedTools,
        esc,
        rep.errors,
        {
          focus,
          folded: rep.foldedSubjects,
          dismissed: rep.dismissedSubjects,
          reopened,
          rememberOpenTopics: rep.rememberOpenTopics,
          pending: rep.pendingSubjects,
          onScreen: rep.onScreen,
          restedBefore: rep.restedBefore,
        },
      );
      units.splice(
        0,
        units.length,
        ...fillSubjectChips(regrouped, exchanges, rep.subjects, esc, focus, false),
      );
      const states = subjectStatesOf(exchanges);
      if (focus) {
        units.unshift({
          key: "subject-focus-line",
          html: subjectFocusLineHtml(
            subjectLook(focus, rep.subjects),
            states.unread.get(focus) ?? 0,
            states.messages.get(focus) ?? 0,
            esc,
          ),
        });
      }
      rep.subjectsSeen?.(states);
    } else {
      rep?.subjectsSeen?.(subjectStatesOf([]));
    }
  }

  // FORK 2026-06-07 — bug task-mq3gn32d (Prompt hopping): the running turn's thinking/tool
  // indicator must render ABOVE the queued bubble. So emit the thinking indicator FIRST, then the
  // queued-but-not-yet-committed prompts as the very last (bottom-most) bubbles, pinned to the
  // bottom in "queuing mode" exactly like Claude Code. The still-streaming turn's
  // continuation/tool output therefore always appears above the queued prompt, never below it.
  // PLACEMENT ONLY (prompt-queue.md PQ-8): this decides WHERE a deferred bubble goes. How it LOOKS
  // comes from its own `_promptState` through prompt-state.ts. This said "grayed" until step U2
  // retired the grey `queued` lane: a deferred prompt now wears the badge of the state the gateway
  // reported for it (BEHIND, dimmed, or STEERED), none while that report is outstanding, and amber
  // when its send was rejected.
  // Queued prompts are deliberately NOT in messages[] (see send()); they are flushed into
  // messages[] at turn-final, which splices them into their correct chronological position (in the
  // middle, within the thinking/tool stream) once the turn that was reading them completes.
  // FORK 2026-08-15 — the gate here used to be `activeRuns.size > 0 || sending`, which made
  // the SERVER lane of renderThinkingIndicator() unreachable. That branch exists precisely
  // for the case where this browser holds NO client run and is not sending — a turn started
  // from another tab, a cron, WhatsApp, or an orchestrator leg — so the one condition it was
  // written for was the one condition that skipped the call entirely. (Companion defect to
  // the missing repaint trigger analysed in docs/2026-08-15-chat-thinking-indicator-missing-
  // while-tab-glows.md, which found the trigger gap but not this gate.)
  //
  // renderThinkingIndicator() already owns the whole decision and returns "" when no branch
  // applies, so the gate was duplicated — and drifted, as duplicated predicates do.
  // FORK 2026-11-14 — a running job's trail (and one no run could hold) sits where its row is: at the end.
  for (const t of jobTrails) {
    if (!placedTrails.has(t.key)) {
      units.push({ key: t.key, html: t.html });
    }
  }
  // FORK 2026-12-21 (timing-owner.ts) — the box of a run that is starting, until its prompt's row arrives: with that run
  // at the end of the chat, never in the topic above it.
  starting.forEach((m, k) => {
    units.push({
      key: chatRowKey(m, view.length + k),
      html: renderMsg(m, view.length + k, false, globalResultMap, globalToolNames),
    });
  });
  const amyTail = deps.amygdalaTail?.() ?? "";
  if (amyTail) units.push({ key: "amy:tail", html: amyTail });
  units.push({ key: THINKING_UNIT_KEY, html: deps.renderThinkingIndicator() });
  // FORK 2026-06-08: render ONLY the queued prompts that belong to the tab on screen. The queue is
  // one global array shared by all tabs; without this filter a prompt queued in one tab showed as a
  // "queued" bubble in EVERY tab.
  const visibleQueued = deps.queuedRows();
  for (let k = 0; k < visibleQueued.length; k++) {
    units.push({
      key: `q:${chatRowKey(visibleQueued[k], view.length + k)}`,
      html: renderMsg(visibleQueued[k], view.length + k, false, globalResultMap, globalToolNames),
    });
  }
  return units;
}
