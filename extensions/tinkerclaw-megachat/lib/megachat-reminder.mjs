/**
 * FORK 2026-12-12 (mega-chat reminder): the system's reminder to an area's root chat (its butler) when the Tasks board
 * holds dropped asks, so the owner never has to remind it twice. Plain JS: the page server loads the state half.
 *
 * Files beside the desk file (cloner-safe, everything from its path):
 *   megachat-reminder.md    the text sent, his to edit; created with DEFAULT_TEXT when missing, read fresh each fire.
 *   megachat-reminder.json  { v: 1, areas: { <area>: { on, everyMin } }, fired: { <area>: ms } }, written temp+rename.
 *                           An area with no entry is on only when it is in DEFAULT_ON; no everyMin = 60.
 *
 *   recall-switch.json      FORK 2026-12-13 (one Auto-remind: recall and the reminder are one
 *                           feature, so one switch): total-recall's per-chat switch, { global, chats: { <sessionKey>: bool } }.
 *                           An area's on/off is its ROOT chat's entry there, so one setting turns both the reminder and
 *                           memory recall on or off. A root with no entry is pinned once from the old `on` above
 *                           (pinAutoRemind), so nothing changes state the day this ships; after that `on` is not read.
 *
 *   megachat-reminder.d/<area>.md   FORK 2026-12-13 (standing jobs: an area's hourly job joins its Auto-remind): the
 *                           area's STANDING JOB, his to edit; sent with the area's reminder on the area's interval, and
 *                           alone when no step is due. Missing or empty = no job; never created. It replaces the hourly
 *                           cron jobs that posted into mega-chat roots (the gateway now refuses those, cron.ts).
 *
 * Fire rule (decideReminder, pure): on; a dropped step due OR a standing job; the root idle (busy === false, no data never counts);
 * at most once per the area's interval (everyMin, default 60 min); never at night, [00:00, 07:30) local time. The loop (startReminderLoop) checks
 * every area of the desk's area book that has a root, every 5 min, the first time 2 min after it starts.
 *
 * The turn runs in the root chat on that chat's own model. When the chat is pinned to a pay-per-token route, the
 * reminder's headline says so (`· pinned to <model>, pay-per-token`), so the spend is never silent; it does not move
 * the turn to another model (sessions.send has no per-turn model, and the pin is his).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAreaId } from "./pending-decisions.mjs";
import { stuckCount, stuckGroups, stuckLines, sweepText } from "./stuck-guard.mjs";
import { boardFeed, taskCardsDirFor } from "./task-cards.mjs";

// FORK 2026-12-14 (stuck guard): the ticket tool, named in the sweep's instructions.
export const TICKET_CLI = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../cli/openclaw-ticket.mjs",
);

export const DEFAULT_TEXT =
  "Reminder: the board shows open or dropped asks. Finish them, or put the one blocker to him.";
export const DEFAULT_ON = Object.freeze(["tinkerclaw"]);
export const REMINDER_GAP_MS = 60 * 60_000;
// FORK 2026-12-13 (reminder interval): the intervals the owner may pick per area, in minutes; the default is 60.
export const REMINDER_EVERY_MIN = Object.freeze([15, 30, 60, 120, 240]);
export const DEFAULT_EVERY_MIN = REMINDER_GAP_MS / 60_000;
export const isReminderEvery = (x) => REMINDER_EVERY_MIN.includes(x);
export const REMINDER_MARK = "⟦AGENT:⏰ Reminder⟧";
const TEXT_MAX = 4000;
const JOB_MAX = 8000;
const LABEL_MAX = 80;
const LISTED_MAX = 12;
const NIGHT_END_MIN = 7 * 60 + 30;

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const own = (o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined);
const canon = (k) => (k.startsWith("agent:") ? k : `agent:main:${k}`);
const defaultDeskFile = () => path.join(os.homedir(), ".openclaw", "data", "tinker-ui-state.json");

export function reminderPaths(deskFile) {
  const dir = path.dirname(deskFile);
  return {
    md: path.join(dir, "megachat-reminder.md"),
    state: path.join(dir, "megachat-reminder.json"),
  };
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** The prompt, fresh from disk: trimmed, empty → DEFAULT_TEXT, at most 4000 chars. Creates the file when missing. */
export function readReminderText(deskFile) {
  const { md } = reminderPaths(deskFile);
  let raw;
  try {
    raw = fs.readFileSync(md, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") {
      return DEFAULT_TEXT;
    }
    writeAtomic(md, `${DEFAULT_TEXT}\n`);
    raw = DEFAULT_TEXT;
  }
  const text = raw.trim();
  return text ? text.slice(0, TEXT_MAX) : DEFAULT_TEXT;
}

// ── standing jobs (FORK 2026-12-13) ──

/** The area's standing-job file: megachat-reminder.d/<area>.md beside the desk file. */
export function standingJobFile(deskFile, area) {
  return path.join(path.dirname(deskFile), "megachat-reminder.d", `${area}.md`);
}

/** The area's standing job, fresh from disk: { text, path }, at most 8000 chars; null when missing or empty. */
export function readStandingJob(deskFile, area) {
  if (!isAreaId(area)) {
    return null;
  }
  const file = standingJobFile(deskFile, area);
  let text;
  try {
    text = fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
  return text ? { text: text.slice(0, JOB_MAX), path: file } : null;
}

/** A model id billed per token: a DeepInfra, OpenRouter or Moonshot route, or any Kimi. The same rule as
 *  isPayPerTokenModelId (cli/openclaw-ticket.mjs); the plugin passes the gateway's own isPayPerTokenModel. */
export function isPayPerTokenId(id) {
  const m = typeof id === "string" ? id.trim() : "";
  return /^(deepinfra|openrouter|moonshot)\//i.test(m) || /kimi/i.test(m);
}

/** The state file, normalized; missing or corrupt: no entries. */
export function readReminderState(deskFile) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(reminderPaths(deskFile).state, "utf8"));
  } catch {
    doc = null;
  }
  const areas = {};
  const fired = {};
  for (const [id, v] of Object.entries(isObj(own(doc, "areas")) ? doc.areas : {})) {
    // FORK 2026-12-13 (reminder interval): an entry keeps a valid on and/or a valid everyMin.
    if (!isAreaId(id)) {
      continue;
    }
    const entry = {};
    if (typeof own(v, "on") === "boolean") {
      entry.on = v.on;
    }
    if (isReminderEvery(own(v, "everyMin"))) {
      entry.everyMin = v.everyMin;
    }
    if (Object.keys(entry).length) {
      areas[id] = entry;
    }
  }
  for (const [id, v] of Object.entries(isObj(own(doc, "fired")) ? doc.fired : {})) {
    if (isAreaId(id) && isNum(v)) {
      fired[id] = v;
    }
  }
  return { v: 1, areas, fired };
}

function writeState(deskFile, change) {
  const state = readReminderState(deskFile);
  change(state);
  writeAtomic(reminderPaths(deskFile).state, `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

export function isReminderOn(state, area) {
  const v = own(own(state, "areas"), area);
  return typeof own(v, "on") === "boolean" ? v.on : DEFAULT_ON.includes(area);
}

export function setReminderOn(deskFile, area, on) {
  return writeState(deskFile, (s) => {
    s.areas[area] = { ...s.areas[area], on: on === true };
  });
}

// ── one Auto-remind (FORK 2026-12-13) ──

/** total-recall's switch file: beside the desk file, as the gateway keeps it (<state dir>/data/recall-switch.json). */
export function autoRemindFile(deskFile) {
  return path.join(path.dirname(deskFile), "recall-switch.json");
}

/** The switch file as total-recall reads it: missing or corrupt = global on, no chat entries. */
export function readAutoRemind(deskFile) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(autoRemindFile(deskFile), "utf8"));
  } catch {
    doc = null;
  }
  const chats = {};
  for (const [k, v] of Object.entries(isObj(own(doc, "chats")) ? doc.chats : {})) {
    if (typeof v === "boolean") {
      chats[k] = v;
    }
  }
  return { ...(isObj(doc) ? doc : {}), global: own(doc, "global") !== false, chats };
}

/** The area's one switch: its root's entry (and global); a root not pinned yet falls back to the old `on`. */
export function autoRemindOn(sw, state, area, rootKey) {
  if (!sw.global) {
    return false;
  }
  return rootKey && typeof sw.chats[rootKey] === "boolean"
    ? sw.chats[rootKey]
    : isReminderOn(state, area);
}

/** Writes one root's entry, keeping every other field of the file. */
export function setAutoRemind(deskFile, rootKey, on) {
  const sw = readAutoRemind(deskFile);
  sw.chats[rootKey] = on === true;
  writeAtomic(autoRemindFile(deskFile), `${JSON.stringify(sw, null, 2)}\n`);
}

/** Every root without an entry gets the old `on` of its area, in one write; returns how many were pinned. */
export function pinAutoRemind(deskFile, areas) {
  const sw = readAutoRemind(deskFile);
  const state = readReminderState(deskFile);
  let n = 0;
  for (const a of areas) {
    if (typeof sw.chats[a.rootKey] !== "boolean") {
      sw.chats[a.rootKey] = isReminderOn(state, a.id);
      n++;
    }
  }
  if (n) {
    writeAtomic(autoRemindFile(deskFile), `${JSON.stringify(sw, null, 2)}\n`);
  }
  return n;
}

/** The root chat of an area from the desk file, "" when the area has none (or the file is unreadable). */
export function rootKeyOf(deskFile, area) {
  try {
    return (
      rootedAreas(JSON.parse(fs.readFileSync(deskFile, "utf8"))).find((a) => a.id === area)
        ?.rootKey ?? ""
    );
  } catch {
    return "";
  }
}

// FORK 2026-12-13 (reminder interval): the area's interval in minutes; no entry or an old file = 60.
export function reminderEveryMin(state, area) {
  const v = own(own(state, "areas"), area);
  return isReminderEvery(own(v, "everyMin")) ? v.everyMin : DEFAULT_EVERY_MIN;
}

/** Sets the area's interval; a value outside REMINDER_EVERY_MIN is refused: { ok: false, why: "bad-every" }. */
export function setReminderEvery(deskFile, area, everyMin) {
  if (!isReminderEvery(everyMin)) {
    return { ok: false, why: "bad-every" };
  }
  const state = writeState(deskFile, (s) => {
    s.areas[area] = { ...s.areas[area], everyMin };
  });
  return { ok: true, state };
}

export function markFired(deskFile, area, now) {
  return writeState(deskFile, (s) => {
    s.fired[area] = now;
  });
}

/** The steps the reminder names: dropped steps of cards neither done nor dismissed, longest quiet first. */
export function dueSteps(feed) {
  const out = [];
  for (const c of Array.isArray(feed?.cards) ? feed.cards : []) {
    if (c.dismissedAt != null || c.doneAt != null) {
      continue;
    }
    for (const s of Array.isArray(c.steps) ? c.steps : []) {
      if (s.dropped == null) {
        continue;
      }
      const label = String(s.label || s.ask || "")
        .replace(/\s+/g, " ")
        .trim();
      out.push({
        card: c.id,
        step: s.id,
        level: s.dropped.level,
        quietMs: s.dropped.quietMs,
        label: label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label,
      });
    }
  }
  return out.toSorted(
    (a, b) =>
      b.quietMs - a.quietMs ||
      (a.card < b.card ? -1 : a.card > b.card ? 1 : 0) ||
      (a.step < b.step ? -1 : a.step > b.step ? 1 : 0),
  );
}

/** Minutes since local midnight in that time zone. */
function localMinutes(now, timeZone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const num = (t) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return num("hour") * 60 + num("minute");
}

/** The fire rule, pure. `due` is the list of due steps (or their count); `everyMin` the gap (bad or none = 60);
 *  `standing` true when the area has a standing job, which fires on its interval with no step due. */
export function decideReminder({
  now,
  on,
  rootBusy,
  lastFiredAt,
  due,
  timeZone,
  everyMin,
  standing,
}) {
  if (on !== true) {
    return { fire: false, why: "off" };
  }
  const n = Array.isArray(due) ? due.length : isNum(due) ? due : 0;
  if (n <= 0 && standing !== true) {
    return { fire: false, why: "nothing-due" };
  }
  if (rootBusy !== false) {
    return { fire: false, why: "busy" };
  }
  const gapMs = isReminderEvery(everyMin) ? everyMin * 60_000 : REMINDER_GAP_MS;
  if (isNum(lastFiredAt) && now - lastFiredAt < gapMs) {
    return { fire: false, why: "too-soon" };
  }
  if (localMinutes(now, timeZone || "Europe/Madrid") < NIGHT_END_MIN) {
    return { fire: false, why: "night" };
  }
  return { fire: true };
}

const quietText = (ms) =>
  ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min` : `${Math.floor(ms / 3_600_000)} h`;

/**
 * The message, in the exact shape the page parses (DESIGN "The message"): the headline on the mark's line, then
 * `Prompt file:` (the standing job's file when there is one, else the shared reminder text). FORK 2026-12-13: `job`
 * ({ text, path }) is the area's standing job, sent first; `metered` the chat's pay-per-token pin, named in the
 * headline. With no job and no steps due nothing is sent (decideReminder), so at least one part is always here.
 */
export function reminderMessage({ due, text, mdPath, job = null, metered = "", sweep = null }) {
  // FORK 2026-12-14 (stuck guard: the owner wants each Auto-remind fire to sweep stuck cards): with `sweep`
  // ({ area, groups, cli }) the message carries the stuck sweep: its instructions and every stuck kind (check,
  // stopped, overdue, backfill) in the same `- CARD · STEP · …` lines, in place of the dropped-only list.
  if (sweep && stuckCount(sweep.groups) > 0) {
    const g = sweep.groups;
    const head = [
      job ? "standing job" : "",
      `stuck sweep: ${g.check.length} to check, ${g.stopped.length + g.overdue.length} dropped, ${g.backfill.length} backfill`,
      metered ? `pinned to ${metered}, pay-per-token` : "",
    ].filter(Boolean);
    const out = [`${REMINDER_MARK} ${head.join(" · ")}`, `Prompt file: ${job ? job.path : mdPath}`];
    if (job) {
      out.push(`Reminder text file: ${mdPath}`, "", job.text);
    }
    out.push(
      "",
      text,
      "",
      sweepText({ area: sweep.area, cli: sweep.cli }),
      "",
      "Steps to look at (card · step · kind · …):",
      ...stuckLines(g),
    );
    return out.join("\n");
  }
  const n = due.length;
  const lines = due
    .slice(0, LISTED_MAX)
    .map((d) => `- ${d.card} · ${d.step} · ${d.level} · ${quietText(d.quietMs)} · ${d.label}`);
  if (n > LISTED_MAX) {
    lines.push(`- and ${n - LISTED_MAX} more`);
  }
  const head = [
    job ? "standing job" : "",
    n > 0 || !job ? `${n} dropped ${n === 1 ? "ask" : "asks"}` : "",
    metered ? `pinned to ${metered}, pay-per-token` : "",
  ].filter(Boolean);
  const out = [`${REMINDER_MARK} ${head.join(" · ")}`, `Prompt file: ${job ? job.path : mdPath}`];
  if (job && n > 0) {
    out.push(`Reminder text file: ${mdPath}`);
  }
  if (job) {
    out.push("", job.text);
  }
  if (n > 0 || !job) {
    out.push("", text, "", "Steps to look at (card · step · level · quiet):", ...lines);
  }
  return out.join("\n");
}

/** The area book's areas that have a root chat: [{ id, name, rootKey }]. The same reading as butler-contract.ts
 *  readAreaView (a TypeScript module the page server cannot load, so these lines are written again). */
export function rootedAreas(desk) {
  let book;
  try {
    book = JSON.parse(String(own(own(desk, "choices"), "areas:book") ?? ""));
  } catch {
    return [];
  }
  if (!isObj(book) || book.on !== true || !Array.isArray(book.areas)) {
    return [];
  }
  const rawRoots = isObj(book.roots) ? book.roots : {};
  const taken = new Set();
  const seen = new Set();
  return book.areas.flatMap((a) => {
    if (!isObj(a) || typeof a.id !== "string" || seen.has(a.id)) {
      return [];
    }
    const v = a.id === "main" ? undefined : own(rawRoots, a.id);
    const key = typeof v === "string" && v.trim() ? canon(v.trim()) : "";
    if (!key || taken.has(key) || !isAreaId(a.id)) {
      return [];
    }
    seen.add(a.id);
    taken.add(key);
    const name = typeof a.name === "string" && a.name.trim() ? a.name.trim() : a.id;
    return [{ id: a.id, name, rootKey: key }];
  });
}

/**
 * FORK 2026-12-14 (stuck guard, cause 5): "sweep now" on his order, the same blue ⏰ Reminder message sent into an
 * area's root at once: no interval, no night rule, and the area's switch is neither read nor changed (his order is
 * the switch for this one send). The root speaks in its own chat (fromSessionKey = the root), the voice the loop
 * uses, so the area gate that refuses one root writing to another is not involved. -> { ok, area, stuck, why? }
 */
export async function sweepNow({
  area,
  callGateway,
  liveness,
  deskFile = defaultDeskFile(),
  now = Date.now(),
  ticketCli = TICKET_CLI,
}) {
  let desk;
  try {
    desk = JSON.parse(fs.readFileSync(deskFile, "utf8"));
  } catch {
    return { ok: false, area, why: "no desk file" };
  }
  const areas = rootedAreas(desk);
  const a = areas.find((x) => x.id === area);
  if (!a) {
    return { ok: false, area, why: "no such area with a root chat" };
  }
  // FORK 2026-12-20: a fresh minion answer before the sweep (createLiveness refresh); a CLI liveness has none.
  await liveness.refresh?.(now);
  const live = liveness.at(now);
  const feed = boardFeed({
    dir: taskCardsDirFor(deskFile),
    areas,
    area,
    now,
    live,
    familiesOf: () => null,
  });
  const groups = stuckGroups(feed);
  if (!stuckCount(groups)) {
    return { ok: true, area, stuck: 0, sent: false, why: "nothing stuck" };
  }
  const message = reminderMessage({
    due: dueSteps(feed),
    text: "Sweep now, on the owner's order.",
    mdPath: reminderPaths(deskFile).md,
    sweep: { area, groups, cli: ticketCli },
  });
  await callGateway({
    method: "sessions.send",
    params: {
      key: a.rootKey,
      message,
      idempotencyKey: `sweep-${area}-${now}`,
      fromSessionKey: a.rootKey,
    },
    timeoutMs: 60_000,
  });
  return { ok: true, area, stuck: stuckCount(groups), sent: true, rootKey: a.rootKey };
}

/**
 * The loop. liveness: createLiveness() of task-cards-api.mjs (injected, so the two modules do not import each
 * other); callGateway: the plugin SDK's. tick() is one pass over every area: [{ area, fire, why?, steps? }].
 */
export function startReminderLoop({
  log = () => {},
  callGateway,
  liveness,
  deskFile = defaultDeskFile(),
  timeZone = "Europe/Madrid",
  everyMs = 300_000,
  firstMs = 120_000,
  now = Date.now,
  isMetered = isPayPerTokenId,
  ticketCli = TICKET_CLI,
}) {
  let running = false;

  async function tick() {
    if (running) {
      return [];
    }
    running = true;
    try {
      let desk;
      try {
        desk = JSON.parse(fs.readFileSync(deskFile, "utf8"));
      } catch {
        return [];
      }
      const areas = rootedAreas(desk);
      if (!areas.length) {
        return [];
      }
      const pinned = pinAutoRemind(deskFile, areas);
      if (pinned) {
        log(`[reminder] pinned ${pinned} root(s) in ${autoRemindFile(deskFile)}`);
      }
      const dir = taskCardsDirFor(deskFile);
      const out = [];
      for (const a of areas) {
        const t = now();
        // FORK 2026-12-20 (stuck sweep): a fresh minion answer first, so a ticket's running job is seen this pass.
        await liveness.refresh?.(t);
        const live = liveness.at(t);
        const state = readReminderState(deskFile);
        const on = autoRemindOn(readAutoRemind(deskFile), state, a.id, a.rootKey);
        const feed = on
          ? boardFeed({ dir, areas, area: a.id, now: t, live, familiesOf: () => null })
          : null;
        const due = feed ? dueSteps(feed) : [];
        // FORK 2026-12-14 (stuck guard): every fire is a sweep; claimed and backfill steps are due too.
        const groups = feed ? stuckGroups(feed) : null;
        const job = on ? readStandingJob(deskFile, a.id) : null;
        const root = live(a.rootKey);
        const verdict = decideReminder({
          now: t,
          on,
          rootBusy: root.busy,
          lastFiredAt: state.fired[a.id],
          due: groups ? Math.max(due.length, stuckCount(groups)) : due,
          timeZone,
          everyMin: reminderEveryMin(state, a.id),
          standing: job !== null,
        });
        if (!verdict.fire) {
          out.push({ area: a.id, ...verdict });
          continue;
        }
        // Written first: a send that hangs or fails never makes the next pass fire again within the interval.
        markFired(deskFile, a.id, t);
        const { md } = reminderPaths(deskFile);
        const pin = typeof root.pin === "string" ? root.pin : "";
        const metered = pin && isMetered(pin) ? pin : "";
        const message = reminderMessage({
          due,
          text: readReminderText(deskFile),
          mdPath: md,
          job,
          metered,
          sweep: groups ? { area: a.id, groups, cli: ticketCli } : null,
        });
        try {
          await callGateway({
            method: "sessions.send",
            params: {
              key: a.rootKey,
              message,
              idempotencyKey: `reminder-${a.id}-${t}`,
              // an ⟦AGENT⟧ message must name its sender; the root's own chat is the one place it may always speak
              fromSessionKey: a.rootKey,
            },
            timeoutMs: 60_000,
          });
          log(
            `[reminder] fired area=${a.id} steps=${due.length} stuck=${groups ? stuckCount(groups) : 0} job=${job ? "yes" : "no"}${metered ? ` metered=${metered}` : ""}`,
          );
          out.push({ area: a.id, fire: true, steps: due.length, ...(job ? { job: true } : {}) });
        } catch (e) {
          log(`[reminder] send failed area=${a.id}: ${e?.message ?? e}`);
          out.push({ area: a.id, fire: false, why: "send-failed" });
        }
      }
      return out;
    } finally {
      running = false;
    }
  }

  const safeTick = () =>
    tick().catch((e) => {
      log(`[reminder] pass failed: ${e?.message ?? e}`);
    });
  let interval = null;
  const first = setTimeout(() => {
    void safeTick();
    interval = setInterval(() => void safeTick(), everyMs);
    interval.unref?.();
  }, firstMs);
  first.unref?.();

  function stop() {
    clearTimeout(first);
    if (interval) {
      clearInterval(interval);
    }
  }

  return { tick, stop };
}
