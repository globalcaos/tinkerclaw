/**
 * FORK 2026-12-11 (tasks panel): the Tasks panel's HTTP API, one module for both servers that serve the page (the
 * owner's page server, scripts/tinker-prod-ui.mjs, and the gateway, gateway-routes.ts of this plugin), so both
 * answer the same JSON. The store is lib/task-cards.mjs; this module only routes, reads liveness and pushes.
 *
 *   GET  /api/tasks?area=<id>|all        -> the board feed (boardFeed). An unknown area or no store: no cards.
 *   POST /api/tasks/seen {}              -> { ok: true, at }   (he opened the panel)
 *   POST /api/tasks/dismiss {id}         -> { ok: true }
 *   POST /api/tasks/restore {id}         -> { ok: true }
 *   POST /api/tasks/discussed {id, step?} -> { ok: true }     (his Discuss prompt reached the root chat)
 *   GET  /api/tasks/reminder?area=<id>   -> { ok, area, on, everyMin, file, lastAt }   (the mega-chat reminder)
 *   POST /api/tasks/reminder {area, on?, everyMin?} -> { ok, area, on, everyMin }   (at least one; everyMin ∈ 15|30|60|120|240)
 * Bodies ≤ 4 KB. Store refusals: no-such 404, busy 503, unreadable 500, else 400.
 *
 * Areas and their names: the desk file's area book (choice "areas:book"), plus any area the store holds that the
 * book does not name (named by its id). Liveness of a step's ticket: the agent's sessions.json (busy, updatedAt),
 * parsed again only when its mtime or size moved and at most once a second, and the running long jobs (cached
 * 15 s). No transcript is read. Families: <domainsDir>/<area>.json (`domains`, `lanes`), cached by mtime.
 *
 * Pushes: pageOpened({res, seat}) gets `event: tasks` with {"changed":true} now and on each change of that desk's
 * task-cards/ dir (fs.watch, 150 ms debounce, and a stamp check every 5 s, as the pending panel does); the page then
 * GETs its own area.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isReminderEvery,
  autoRemindOn,
  pinAutoRemind,
  readAutoRemind,
  readReminderState,
  rootKeyOf,
  setAutoRemind,
  readReminderText,
  reminderEveryMin,
  reminderPaths,
  setReminderEvery,
  setReminderOn,
} from "./megachat-reminder.mjs";
import { isAreaId, pendingDirFor } from "./pending-decisions.mjs";
import {
  areasOf,
  boardFeed,
  busyParents,
  dismissCard,
  findCard,
  markSeen,
  minionHubOf,
  minionJobChats,
  noteDiscussed,
  openNeedSet,
  restoreCard,
  runningJobChats,
  taskCardsDirFor,
  undoClear,
} from "./task-cards.mjs";

const MAX_BODY = 4 * 1024;
const SESSIONS_EVERY_MS = 1_000;
const JOBS_EVERY_MS = 15_000;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const STEP_RE = /^s[0-9]{1,6}$/;
export const TASKS_ROUTES = Object.freeze([
  "/api/tasks",
  "/api/tasks/seen",
  "/api/tasks/dismiss",
  "/api/tasks/restore",
  "/api/tasks/discussed",
  "/api/tasks/reminder",
  // FORK 2026-12-22 (docket clearing): Undo on a line of "Cleared for you" puts the card back as it was.
  "/api/tasks/undo-clear",
]);

const isObj = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const own = (o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined);
const canon = (k) => (k.startsWith("agent:") ? k : `agent:main:${k}`);

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        // the rest is drained and dropped, so the 413 still reaches the page
        chunks.length = 0;
        reject(Object.assign(new Error("too large"), { code: "OVERFLOW" }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** A small file parsed again only when its mtime or size moved; `parse` returns the value kept (null = bad). */
function fileCache(parse) {
  const cache = new Map(); // file -> { mtimeMs, size, value }
  return (file) => {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      cache.delete(file);
      return null;
    }
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.value;
    }
    let value = null;
    try {
      value = parse(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {}
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  };
}

/** The desk's area book as [{id, name}]; no book or a bad one: []. Read as butler-contract.ts reads it. */
export function bookAreas(desk) {
  let book;
  try {
    book = JSON.parse(String(own(own(desk, "choices"), "areas:book") ?? ""));
  } catch {
    return [];
  }
  if (!isObj(book) || !Array.isArray(book.areas)) {
    return [];
  }
  const seen = new Set();
  return book.areas.flatMap((a) => {
    if (!isObj(a) || !isAreaId(a.id) || seen.has(a.id)) {
      return [];
    }
    seen.add(a.id);
    return [{ id: a.id, name: typeof a.name === "string" && a.name.trim() ? a.name.trim() : a.id }];
  });
}

/** An area's domains file, read: { domains: [{id, name, color}], lanes: {ticket key: family id} }, or null. */
/**
 * FORK 2026-12-18 (topic blocks, owner 17:01) — an area's topic map, the backfill of the history written before the
 * butler marked his answers: { map: { "oc:<row id>": "<card id>" } }, keyed by the row that opened an exchange
 * (history-reconcile.ts historyRowIdentity). Anything else in the file, or a bad entry, is left out; no map: null.
 */
export function parseTopics(doc) {
  const map = own(doc, "map");
  if (!isObj(map)) {
    return null;
  }
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    if (/^oc:[\w-]{1,64}$/.test(k) && typeof v === "string" && /^t-[0-9a-z]{4,24}$/.test(v)) {
      out[k] = v;
    }
  }
  return out;
}

export function parseDomains(doc) {
  if (!isObj(doc) || !Array.isArray(doc.domains)) {
    return null;
  }
  const domains = doc.domains.flatMap((d) =>
    isObj(d) && typeof d.id === "string" && d.id && typeof d.color === "string"
      ? [{ id: d.id, name: typeof d.name === "string" ? d.name : d.id, color: d.color }]
      : [],
  );
  const lanes = {};
  if (isObj(doc.lanes)) {
    for (const [k, v] of Object.entries(doc.lanes)) {
      if (typeof v === "string") {
        lanes[k] = v;
      }
    }
  }
  return { domains, lanes };
}

/**
 * Liveness of tickets, for boardFeed's `live`: at(now) -> (ticketKey) -> { busy, lastAt, job }.
 *   sessionsFile: one sessions.json for every agent (tests); else <home>/.openclaw/agents/<agent>/sessions/
 *   sessions.json, the agent from `agent:<agent>:…`. `parses` counts the sessions.json parses (tests).
 */
export function createLiveness({ home, sessionsFile, longjobRoot, minionJobs } = {}) {
  const homeDir = () => home ?? os.homedir();
  const jobRoot = () =>
    longjobRoot ??
    process.env.OPENCLAW_LONGJOB_ROOT ??
    path.join(homeDir(), ".openclaw", "canvas", "documents");
  const files = new Map(); // file -> { checkedAt, mtimeMs, size, rows }
  let jobs = { at: -Infinity, set: new Set() };
  // FORK 2026-12-20 (stuck sweep): the chats with a minion job in flight count as running a job, like a longjob. The
  // hub is asked in the background at most every JOBS_EVERY_MS; at() uses the last answer, refresh() waits for one.
  const minionOf = minionJobs ?? (() => minionJobChats(minionHubOf(process.env, homeDir())));
  let minion = { at: -Infinity, set: new Set(), pending: null };
  function refresh(now = Date.now()) {
    if (minion.pending) {
      return minion.pending;
    }
    if (now - minion.at < JOBS_EVERY_MS && now >= minion.at) {
      return Promise.resolve();
    }
    const done = (set) => {
      minion = { at: now, set: set instanceof Set ? set : minion.set, pending: null };
    };
    minion.pending = Promise.resolve()
      .then(minionOf)
      .then(done, () => done(null));
    return minion.pending;
  }
  const self = { parses: 0, at, refresh };

  function rowsOf(file, now) {
    const hit = files.get(file);
    if (hit && now - hit.checkedAt < SESSIONS_EVERY_MS) {
      return hit.rows;
    }
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      files.set(file, { checkedAt: now, mtimeMs: null, size: null, rows: null });
      return null;
    }
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      hit.checkedAt = now;
      return hit.rows;
    }
    let rows = null;
    try {
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      rows = isObj(doc) ? doc : null;
    } catch {}
    self.parses += 1;
    // FORK 2026-12-14: the chats whose sub-agents run, once per parse (busyParents).
    const parents = rows ? busyParents(Object.entries(rows), now) : new Set();
    files.set(file, { checkedAt: now, mtimeMs: st.mtimeMs, size: st.size, rows, parents });
    return rows;
  }

  function at(now) {
    if (now - jobs.at >= JOBS_EVERY_MS || now < jobs.at) {
      jobs = { at: now, set: runningJobChats(jobRoot(), now) };
    }
    void refresh(now);
    const jobSet = jobs.set;
    const minionSet = minion.set;
    return (ticketKey) => {
      const raw = typeof ticketKey === "string" ? ticketKey.trim() : "";
      if (!raw) {
        return { busy: null, lastAt: null, job: false };
      }
      const key = canon(raw);
      const agent = key.split(":")[1] ?? "";
      const file =
        sessionsFile ??
        (agent && !agent.includes("..") && !agent.includes("/")
          ? path.join(homeDir(), ".openclaw", "agents", agent, "sessions", "sessions.json")
          : null);
      const rows = file ? rowsOf(file, now) : null;
      const row = rows ? (own(rows, key) ?? own(rows, key.toLowerCase())) : undefined;
      const job = jobSet.has(key) || minionSet.has(key);
      const children = (file && files.get(file)?.parents?.has(key)) === true;
      if (!isObj(row)) {
        return { busy: children ? true : null, lastAt: null, job, pin: "" };
      }
      const busy = (isObj(row.run) ? row.run.live === true : row.status === "running") || children;
      const lastAt =
        typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) ? row.updatedAt : null;
      // FORK 2026-12-13 (standing jobs): the chat's own model pin, "provider/model" ("" = it follows Auto), so the
      // reminder can say when its turn will run on a pay-per-token route.
      const model = typeof row.modelOverride === "string" ? row.modelOverride.trim() : "";
      const provider = typeof row.providerOverride === "string" ? row.providerOverride.trim() : "";
      const pin = model ? (provider ? `${provider}/${model}` : model) : "";
      // FORK 2026-12-22 (docket round 2): the chat's own name, without the four-letter key tail its label ends with,
      // so a step whose worker has no title shows that name, never "worker mxx0sr12".
      const named = typeof row.label === "string" ? row.label.trim() : "";
      const tail = ` ${key.slice(-4)}`;
      const label = named.endsWith(tail) ? named.slice(0, -tail.length).trim() : named;
      return { busy, lastAt, job, pin, ...(label ? { label } : {}) };
    };
  }

  return self;
}

/** The task-cards files (name, size, mtime): what the 5 s check compares. */
function dirStamp(dir) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return "-";
  }
  return names
    .toSorted()
    .map((name) => {
      try {
        const s = fs.statSync(path.join(dir, name));
        return `${name}:${s.size}:${s.mtimeMs}`;
      } catch {
        return `${name}:-`;
      }
    })
    .join("|");
}

const statusOf = (why) =>
  why === "no-such" ? 404 : why === "busy" ? 503 : why === "unreadable" ? 500 : 400;

/**
 * The routes and pushes, the same shape as createPendingApi.
 *   deskFileForSeat(seat) -> the desk file (null seat = the owner's), or null when a seat is required (hive);
 *   seatOf(req) -> the seat or null; log(line). home, sessionsFile, longjobRoot, domainsDir, topicsDir: for tests.
 */
export function createTasksApi({
  deskFileForSeat,
  seatOf,
  log = () => {},
  home,
  longjobRoot,
  sessionsFile,
  domainsDir,
  topicsDir,
  pollMs = 5_000,
  debounceMs = 150,
}) {
  const pages = new Set();
  const dirs = new Map(); // dir -> { watcher, timer, stamp }
  const liveness = createLiveness({ home, sessionsFile, longjobRoot });
  const readDesk = fileCache((doc) => doc);
  const readDomains = fileCache(parseDomains);
  const domainsRoot = () =>
    domainsDir ?? path.join(home ?? os.homedir(), ".openclaw", "data", "megachat-gantt-domains");
  const readTopics = fileCache(parseTopics);
  const topicsRoot = () =>
    topicsDir ?? path.join(home ?? os.homedir(), ".openclaw", "data", "megachat-topics");
  const deskOfSeat = (seat) => deskFileForSeat(seat ?? null);
  const EVENT = `event: tasks\ndata: ${JSON.stringify({ changed: true })}\n\n`;

  function familiesOf(area) {
    return isAreaId(area) ? readDomains(path.join(domainsRoot(), `${area}.json`)) : null;
  }

  function areasFor(desk, dir) {
    const out = bookAreas(readDesk(desk));
    const known = new Set(out.map((a) => a.id));
    for (const id of areasOf(dir)) {
      if (!known.has(id)) {
        known.add(id);
        out.push({ id, name: id });
      }
    }
    return out;
  }

  function feed(desk, dir, area) {
    const now = Date.now();
    // An area the list does not hold (or a malformed id) gives no cards.
    const areas = areasFor(desk, dir);
    const openNeeds = openNeedSet(pendingDirFor(desk));
    // FORK 2026-12-22 (docket clearing): the page also gets the cleared cards (its "Cleared for you" fold).
    const out = boardFeed({
      dir,
      areas,
      area,
      now,
      live: liveness.at(now),
      familiesOf,
      openNeeds,
      withCleared: true,
    });
    // FORK 2026-12-22 (docket round 2): a step's worker with no title (or only its session key) takes the chat's
    // label, so the page never prints a bare key.
    const live = liveness.at(now);
    for (const c of out.cards) {
      for (const s of c.steps ?? []) {
        const t = s.ticket;
        if (t && (!t.title || t.title.startsWith("agent:"))) {
          const label = live(t.key).label;
          if (label) {
            s.ticket = { ...t, title: label };
          }
        }
      }
    }
    // A joined card's old exchanges belong to the card it went into.
    const into = new Map(
      out.cards.filter((c) => c.cleared?.outcome === "joined").map((c) => [c.id, c.cleared.into]),
    );
    // FORK 2026-12-18 (topic blocks): each shown area's topic map (parseTopics), so the page groups the old history too.
    const topics = {};
    for (const a of areas) {
      if (isAreaId(a.id) && (area === "all" || a.id === area)) {
        const m = readTopics(path.join(topicsRoot(), `${a.id}.json`));
        if (m && Object.keys(m).length) {
          topics[a.id] = into.size
            ? Object.fromEntries(Object.entries(m).map(([row, id]) => [row, into.get(id) ?? id]))
            : m;
        }
      }
    }
    return Object.keys(topics).length ? { ...out, topics } : out;
  }

  function push(dir) {
    const d = dirs.get(dir);
    if (d) {
      d.stamp = dirStamp(dir);
    }
    let n = 0;
    for (const p of pages) {
      if (p.dir === dir) {
        p.res.write(EVENT);
        n += 1;
      }
    }
    return n;
  }

  function changed(dir) {
    const d = dirs.get(dir);
    if (d && dirStamp(dir) !== d.stamp) {
      push(dir);
    }
  }

  function watch(dir) {
    if (dirs.has(dir)) {
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    const d = { watcher: null, timer: null, stamp: dirStamp(dir) };
    dirs.set(dir, d);
    try {
      d.watcher = fs.watch(dir, { persistent: false }, () => {
        clearTimeout(d.timer);
        d.timer = setTimeout(() => changed(dir), debounceMs);
      });
      d.watcher.on("error", () => undefined);
    } catch {
      // the 5 s check still sees every change
    }
  }

  const poll = setInterval(() => {
    for (const dir of dirs.keys()) {
      changed(dir);
    }
  }, pollMs);
  poll.unref?.();

  /** The parsed JSON object of a POST, or null when an answer was already sent. */
  async function postBody(req, res) {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, { ok: false, why: "method" });
      return null;
    }
    let body;
    try {
      body = JSON.parse((await readBody(req, MAX_BODY)).toString("utf8"));
    } catch (e) {
      sendJson(res, e?.code === "OVERFLOW" ? 413 : 400, { ok: false, why: "bad-body" });
      return null;
    }
    if (!isObj(body)) {
      sendJson(res, 400, { ok: false, why: "bad-body" });
      return null;
    }
    return body;
  }

  async function seen(req, res, dir) {
    if (!(await postBody(req, res))) {
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    const r = markSeen(dir, Date.now());
    if (!r.ok) {
      return sendJson(res, statusOf(r.why), { ok: false, why: r.why });
    }
    watch(dir);
    push(dir);
    return sendJson(res, 200, { ok: true, at: r.at });
  }

  async function act(req, res, dir, what) {
    const body = await postBody(req, res);
    if (!body) {
      return;
    }
    const { id, step } = body;
    const stepOk =
      what === "discussed" ? step === undefined || step === null || STEP_RE.test(step) : true;
    if (typeof id !== "string" || !ID_RE.test(id) || !stepOk) {
      return sendJson(res, 400, { ok: false, why: "bad-body" });
    }
    // An Undo names the cleared card itself; the other acts land on the card a joined id went into.
    const found = findCard(dir, id, { follow: what !== "undo-clear" });
    if (!found) {
      return sendJson(res, 404, { ok: false, why: "no-such" });
    }
    const now = Date.now();
    const target = found.card.id;
    const r =
      what === "undo-clear"
        ? undoClear(dir, found.area, id, now)
        : what === "dismiss"
          ? dismissCard(dir, found.area, target, now)
          : what === "restore"
            ? restoreCard(dir, found.area, target, now)
            : noteDiscussed(dir, found.area, target, step ?? null, now);
    if (!r.ok) {
      return sendJson(res, statusOf(r.why), { ok: false, why: r.why });
    }
    if (what === "undo-clear") {
      try {
        fs.appendFileSync(
          path.join(dir, "_clearing-log.jsonl"),
          `${JSON.stringify({ at: now, area: found.area, act: "undo", id, by: "page" })}\n`,
        );
      } catch {}
    }
    watch(dir);
    const n = push(dir);
    log(`[tasks] ${what} area=${found.area} id=${id}${step ? ` step=${step}` : ""} pages=${n}`);
    return sendJson(res, 200, { ok: true });
  }

  // FORK 2026-12-12 (mega-chat reminder): the per-area switch and the prompt file, beside the desk file
  // (lib/megachat-reminder.mjs). GET creates the prompt with the default text when missing.
  async function reminder(req, res, desk, url) {
    if (req.method === "GET") {
      const area = url.searchParams.get("area");
      if (!isAreaId(area)) {
        return sendJson(res, 400, { ok: false, why: "bad-area" });
      }
      readReminderText(desk);
      // FORK 2026-12-13 (one Auto-remind): the on/off is the root chat's entry in recall-switch.json.
      const rootKey = rootKeyOf(desk, area);
      if (rootKey) {
        pinAutoRemind(desk, [{ id: area, rootKey }]);
      }
      const state = readReminderState(desk);
      return sendJson(res, 200, {
        ok: true,
        area,
        on: autoRemindOn(readAutoRemind(desk), state, area, rootKey),
        everyMin: reminderEveryMin(state, area),
        file: reminderPaths(desk).md,
        lastAt: state.fired[area] ?? null,
      });
    }
    if (req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return sendJson(res, 405, { ok: false, why: "method" });
    }
    const body = await postBody(req, res);
    if (!body) {
      return;
    }
    if (!isAreaId(body.area)) {
      return sendJson(res, 400, { ok: false, why: "bad-area" });
    }
    // FORK 2026-12-13 (reminder interval): on and/or everyMin; both checked before either is written.
    const hasOn = body.on !== undefined;
    const hasEvery = body.everyMin !== undefined;
    if ((!hasOn && !hasEvery) || (hasOn && typeof body.on !== "boolean")) {
      return sendJson(res, 400, { ok: false, why: "bad-body" });
    }
    if (hasEvery && !isReminderEvery(body.everyMin)) {
      return sendJson(res, 400, { ok: false, why: "bad-every" });
    }
    const rootKey = rootKeyOf(desk, body.area);
    if (hasOn) {
      if (rootKey) {
        setAutoRemind(desk, rootKey, body.on);
      } else {
        setReminderOn(desk, body.area, body.on);
      }
    }
    if (hasEvery) {
      setReminderEvery(desk, body.area, body.everyMin);
    }
    const state = readReminderState(desk);
    const on = autoRemindOn(readAutoRemind(desk), state, body.area, rootKey);
    const everyMin = reminderEveryMin(state, body.area);
    log(
      `[tasks] reminder area=${body.area}${hasOn ? ` on=${body.on}` : ""}${hasEvery ? ` everyMin=${body.everyMin}` : ""}`,
    );
    return sendJson(res, 200, { ok: true, area: body.area, on, everyMin });
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (!TASKS_ROUTES.includes(pathname)) {
      return false;
    }
    try {
      const desk = deskOfSeat(seatOf(req));
      if (!desk) {
        sendJson(res, 400, { error: "X-Tinker-Seat required" });
        return true;
      }
      if (pathname === "/api/tasks/reminder") {
        await reminder(req, res, desk, url);
        return true;
      }
      const dir = taskCardsDirFor(desk);
      if (pathname === "/api/tasks/seen") {
        await seen(req, res, dir);
        return true;
      }
      if (pathname !== "/api/tasks") {
        await act(req, res, dir, pathname.slice("/api/tasks/".length));
        return true;
      }
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        sendJson(res, 405, { error: "Method not allowed" });
        return true;
      }
      sendJson(res, 200, feed(desk, dir, url.searchParams.get("area") ?? "all"));
    } catch (e) {
      log(`[tasks] ${pathname} failed: ${e?.message ?? e}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, why: "error" });
      }
    }
    return true;
  }

  function pageOpened(page) {
    const desk = deskOfSeat(page?.seat ?? null);
    if (!desk || !page?.res) {
      return;
    }
    const p = { res: page.res, dir: taskCardsDirFor(desk) };
    try {
      watch(p.dir);
      pages.add(p);
      page.res.on("close", () => pages.delete(p));
      page.res.write(EVENT);
    } catch (e) {
      log(`[tasks] page stream failed: ${e?.message ?? e}`);
    }
  }

  function close() {
    clearInterval(poll);
    for (const d of dirs.values()) {
      clearTimeout(d.timer);
      d.watcher?.close();
    }
    dirs.clear();
    pages.clear();
  }

  return { handle, pageOpened, close };
}
