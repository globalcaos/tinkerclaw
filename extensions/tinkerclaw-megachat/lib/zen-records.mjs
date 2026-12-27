/** Read-only projection of an authenticated desk area's Butler sources for paired Zen Worlds. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canon, loadContext, rootsOf, ticketsOf } from "../cli/openclaw-ticket.mjs";
import { isAreaId, isCommandShaped, pendingDirFor, readArea } from "./pending-decisions.mjs";
import { readBoard, readStep, taskCardsDirFor } from "./task-cards.mjs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const JOB = /^[a-z0-9][a-z0-9-]{0,63}$/;
const JOB_PATH = /^\/api\/longjob\/([a-z0-9][a-z0-9-]{0,63})\/state\.json$/;
const SESSION = /^agent:[A-Za-z0-9_-]+:[A-Za-z0-9:._-]{1,250}$/;
const PANEL_STATES = new Set(["open", "dismissed", "answered", "dropped"]);
const DAY = 86_400_000;
const JOB_STATES = new Set(["running", "done", "failed", "stopped", "cancelled", "ended"]);
const own = (o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined);
const text = (s, n = 600) => (typeof s === "string" ? s.trim().slice(0, n) : "");
const validId = (s) => typeof s === "string" && ID.test(s);
const iso = (value) => {
  const n =
    typeof value === "number"
      ? value
      : /^\d{4}-\d{2}-\d{2}T/.test(value ?? "") && /(?:Z|[+-]\d{2}:\d{2})$/.test(value)
        ? Date.parse(value)
        : NaN;
  return Number.isFinite(n) && n > 0 && n <= 8.64e15 ? new Date(n).toISOString() : null;
};
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hrefOfChat = (key) => `/tinker/?tab=${encodeURIComponent(key)}`;
const recordsEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function deny() {
  throw Object.assign(new Error("Worlds area unavailable"), { code: "scope-denied" });
}

function storeStamp(file) {
  try {
    const s = fs.lstatSync(file, { bigint: true });
    return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(":");
  } catch (e) {
    return e.code === "ENOENT" ? "absent" : "unreadable";
  }
}

/** A valid native empty store is live; missing/damaged/racing stores are unknown, not empty proof. */
function readStore(file, before, field, area, load) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 16 * 1024 * 1024) return null;
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    const raw = doc?.v === 1 && Array.isArray(doc[field]) ? doc[field] : null;
    if (raw === null || (doc.area !== undefined && doc.area !== area)) return null;
    const ids = raw.map((r) => r?.id);
    if (!ids.every(validId) || new Set(ids).size !== ids.length) return null;
    const rows = load(path.dirname(file), area)[field];
    if (
      before !== storeStamp(file) ||
      !recordsEqual(
        ids,
        rows.map((r) => r.id),
      )
    )
      return null;
    if (
      field === "cards" &&
      raw.some(
        (r, i) =>
          !Array.isArray(r.steps) ||
          r.steps.length !== rows[i].steps.length ||
          (r.link != null && !rows[i].link) ||
          r.steps.some((step, j) => step.ticket != null && !rows[i].steps[j].ticket),
      )
    )
      return null;
    return rows;
  } catch {
    return null;
  }
}

function areaScope(deskFile, area) {
  const ctx = loadContext({
    desk: deskFile,
    requests: path.join(path.dirname(deskFile), "chain-requests.json"),
  });
  const root = rootsOf(ctx.book).get(area);
  if (
    !SESSION.test(root ?? "") ||
    ctx.book?.areas.filter((a) => a?.id === area).length !== 1 ||
    ctx.book.areas.some((a) => a?.id !== area && canon(own(ctx.book.roots, a?.id)) === root)
  )
    deny();
  const keys = new Set([root]);
  for (const { key } of ticketsOf(ctx, root)) {
    if (SESSION.test(key)) keys.add(key);
  }
  return { root, keys };
}

function localLink(href) {
  if (
    typeof href !== "string" ||
    href.length > 1000 ||
    !/^\/(?!\/)/.test(href) ||
    /[\s\\]/.test(href)
  )
    return null;
  try {
    return new URL(href, "https://local.invalid");
  } catch {
    return null;
  }
}

const topicId = (id) => typeof id === "string" && /^([a-z][a-z0-9_-]{0,63}):[a-f0-9]{16}$/.test(id);
function linkedTopic(row) {
  const url = localLink(row.link?.href);
  const id = url && /^\/zen\/?$/.test(url.pathname) ? url.searchParams.get("card") : null;
  return topicId(id) ? id : null;
}
const explicitTopic = (row) => (topicId(row.zen) ? row.zen : linkedTopic(row));

function inAccount(row, acct, topic) {
  return (row.acct === undefined || row.acct === acct) && (!topic || topic.startsWith(`${acct}:`));
}

function knowledgeHref(href) {
  if (
    typeof href !== "string" ||
    href.length > 1000 ||
    !/^https:\/\//.test(href) ||
    /[\s\\]/.test(href)
  )
    return null;
  try {
    const url = new URL(href);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {}
  return null;
}

function record(id, kind, row, fields) {
  return { id, kind, project: validId(row.project) ? row.project : null, ...fields };
}

function revise(row, evidence = null) {
  return { ...row, revision: hash([row, evidence]) };
}

function taskRecords(row, topic, openNeeds) {
  if (row.dropped) return [];
  const states = row.steps.map((step) => readStep(step, openNeeds).state);
  // Without a scoped liveness feed, do not infer a stopped ticket from its age.
  const state = row.dismissedAt
    ? "dismissed"
    : states.includes("needs-you")
      ? "needs-you"
      : row.doneAt || (states.length && states.every((s) => s === "done"))
        ? "done"
        : states.some((s) => s === "claimed" || s === "going" || s === "todo") || !states.length
          ? "going"
          : "parked";
  const at = iso(row.changedAt || row.createdAt);
  const task = record(`task:${row.id}`, "task", row, {
    title: text(row.title, 120),
    state,
    at,
    status: "live",
    ...(row.line ? { note: text(row.line, 140) } : {}),
    ...(topic ? { topic, href: `/zen/?card=${encodeURIComponent(topic)}` } : {}),
  });
  const result = [revise(task)];
  const title = text(row.link?.label, 120);
  const base = { at, state: "linked", status: "live" };
  if (topic) {
    result.push(
      revise(
        record(
          `communication:${topic}`,
          "communication",
          {},
          {
            ...base,
            title: "Linked Zen communication",
            topic,
            href: task.href,
          },
        ),
      ),
    );
  } else if (title && ["doc", "page", "draft", "answer", "picture"].includes(row.link?.kind)) {
    const href = knowledgeHref(row.link.href);
    if (href)
      result.push(
        revise(record(`knowledge:${row.id}`, "knowledge", row, { ...base, title, href })),
      );
  }
  return result;
}

function taskTopics(tasks, keys, acct) {
  const candidates = new Map();
  for (const task of tasks ?? []) {
    if (task.dropped) continue;
    const topic = explicitTopic(task);
    const allowed =
      inAccount(task, acct, topic) &&
      task.steps.every((step) => !step.ticket || keys.has(canon(step.ticket.key)));
    for (const step of task.steps) {
      const key = canon(step.ticket?.key);
      if (!keys.has(key)) continue;
      const byTask = candidates.get(key) ?? new Map();
      const entry = byTask.get(task.id) ?? { topic, allowed, needs: new Set() };
      if (validId(step.need)) entry.needs.add(step.need);
      byTask.set(task.id, entry);
      candidates.set(key, byTask);
    }
  }
  return candidates;
}

function panelEntries(rows, { acct, area, keys, now, candidates, boardDamaged }) {
  const panel = [],
    records = [];
  const suppressed = new Set();
  let complete = true;
  for (const row of rows ?? []) {
    const key = canon(row.ticket);
    if (!inAccount(row, acct)) continue;
    const why = typeof row.why === "string" ? row.why : "";
    const direct = new Set(
      [
        topicId(row.zen) ? row.zen : null,
        linkedTopic(row),
        ...[...why.matchAll(/\bzen:([a-z][a-z0-9_-]{0,63}:[a-f0-9]{16})\b/g)].map((hit) => hit[1]),
      ].filter(Boolean),
    );
    const sameAccount = [...direct].filter((id) => id.startsWith(`${acct}:`));
    if (direct.size && !sameAccount.length) continue;
    if (direct.size > 1) {
      complete = false;
      continue;
    }
    if (!keys.has(key)) {
      // The area can still attest that this topic was filed there. It cannot attest that we may
      // show the ticket, answer, title, or even the native decision id after the ticket moved.
      if (sameAccount.length) suppressed.add(sameAccount[0]);
      else complete = false;
      continue;
    }
    const matches = [...(candidates.get(key)?.values() ?? [])];
    const targeted = matches.filter((task) => task.needs.has(row.id));
    const related = targeted.length ? targeted : matches;
    if (
      !direct.size &&
      (boardDamaged || (related.length > 1 && related.some((task) => task.topic)))
    )
      complete = false;
    if (!direct.size && related.some((task) => !task.allowed)) {
      complete = false;
      continue;
    }
    const topic = sameAccount[0] ?? (related.length === 1 ? related[0].topic : null);
    if (!inAccount(row, acct, topic)) continue;
    const state = row.state;
    const round = Number.isSafeInteger(row.round) && row.round > 0 ? row.round : 0;
    const closed =
      state === "answered" ? row.answer : state === "dismissed" ? row.dismissed : row.dropped;
    const at = iso(closed?.at) ?? iso(row.at);
    panel.push({ id: row.id, area, state, round, at, ...(topic ? { zen: topic } : {}) });
    if (state === "dropped") continue;
    const options =
      Array.isArray(row.options) &&
      row.options.length >= 2 &&
      row.options.length <= 4 &&
      row.options.every(
        (o) =>
          text(o?.label, 40) &&
          text(o?.text, 300) &&
          o.label.length <= 40 &&
          o.text.length <= 300 &&
          !isCommandShaped(o.text),
      )
        ? row.options.map((o) => ({ label: o.label, text: o.text }))
        : [];
    const recommendation = Number.isInteger(row.recommended)
      ? (options[row.recommended]?.text ?? null)
      : null;
    const before = iso(row.before);
    const quiet = own(row, "quiet") === true;
    const decision = revise(
      record(`decision:${row.id}`, "decision", row, {
        title: text(row.title, 120) || "Decision",
        state,
        at,
        status: "live",
        href: hrefOfChat(key),
        ...(before ? { deadline: before } : {}),
        ...(topic ? { topic } : {}),
        decision: {
          id: row.id,
          area,
          round,
          why: text(row.why),
          recommendation,
          before,
          quiet,
          options,
          status: state,
        },
      }),
      [key, row.at, closed?.at],
    );
    const remaining = Date.parse(before) - now;
    decision.decision.urgent = !quiet && state === "open" && remaining > 0 && remaining <= DAY;
    records.push(decision);
  }
  return { panel, records, suppressed, complete };
}

/** Native jobs expose their id in explicit state links. Do not list the global job directory. */
function referencedJobs(jobRoot, ids) {
  if (!jobRoot) return [];
  return [...ids].flatMap((id) => {
    try {
      const dir = path.join(jobRoot, `lj-${id}`);
      if (!fs.lstatSync(dir).isDirectory()) return [];
      const file = path.join(dir, "state.json");
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 1_000_000) return [];
      const job = JSON.parse(fs.readFileSync(file, "utf8"));
      return job?.id === id || job?.id === `lj-${id}` ? [job] : [];
    } catch {
      return [];
    }
  });
}

function jobRecord(row, { acct, now, keys, root }) {
  const key = canon(row?.chat || row?.session);
  const id = text(row?.id, 80).replace(/^lj-/, "");
  const topic = explicitTopic(row ?? {});
  if (
    !JOB.test(id) ||
    !keys.has(key) ||
    !inAccount(row, acct, topic) ||
    !JOB_STATES.has(row.status)
  )
    return null;
  const at = iso(row.updatedAt) ?? iso(row.finishedAt) ?? iso(row.startedAt);
  const age = now - Date.parse(at);
  const status = !at ? "unknown" : age >= -300_000 && age <= 300_000 ? "live" : "stale";
  return revise(
    record(`job:${id}`, "job", row, {
      title: text(row.label, 120) || "Job",
      at,
      state: row.status,
      status,
      href: hrefOfChat(root),
      ...(topic ? { topic } : {}),
    }),
    key,
  );
}

/**
 * The route authorizes the caller and account mapping first. Re-read the current exact area for each call.
 * jobsForSessions (optional) must be an exact-scope reader, not the global /api/longjob/list census;
 * it receives only the verified root/ticket keys. Results are filtered again before projection.
 */
export async function readWorldRecords({
  deskFile,
  user,
  area,
  acct,
  jobRoot,
  now = Date.now(),
  jobsForSessions,
} = {}) {
  if (!path.isAbsolute(deskFile ?? "") || !text(user, 200) || !isAreaId(area) || !isAreaId(acct))
    deny();
  const { root, keys } = areaScope(deskFile, area);
  const chatHref = hrefOfChat(root);
  const boardFile = path.join(taskCardsDirFor(deskFile), `${area}.json`);
  const panelFile = path.join(pendingDirFor(deskFile), `${area}.json`);
  const boardStamp = storeStamp(boardFile),
    panelStamp = storeStamp(panelFile);
  const tasks = readStore(boardFile, boardStamp, "cards", area, readBoard);
  const pending = readStore(panelFile, panelStamp, "items", area, readArea);
  const panelReadable =
    pending !== null && pending.every((p) => p?.area === area && PANEL_STATES.has(p.state));
  const candidates = taskTopics(tasks, keys, acct);
  const projected = panelEntries(panelReadable ? pending : null, {
    acct,
    area,
    keys,
    now,
    candidates,
    boardDamaged: tasks === null && boardStamp !== "absent",
  });
  const panelLive = panelReadable && projected.complete;
  const openNeeds = panelReadable
    ? new Set(projected.panel.filter((p) => p.state === "open").map((p) => p.id))
    : null;
  const ids = new Set();
  for (const row of tasks ?? []) {
    const topic = explicitTopic(row);
    if (
      !inAccount(row, acct, topic) ||
      row.steps.some((step) => step.ticket && !keys.has(canon(step.ticket.key)))
    )
      continue;
    projected.records.push(...taskRecords(row, topic, openNeeds));
    const link = localLink(row.link?.href);
    const id = link && JOB_PATH.exec(link.pathname)?.[1];
    if (!row.dropped && id) ids.add(id);
  }
  let jobsStatus = "unknown";
  let jobs = referencedJobs(jobRoot, ids);
  if (jobsForSessions) {
    try {
      const found = await jobsForSessions([...keys]);
      if (Array.isArray(found)) {
        jobs = [...found, ...jobs];
        jobsStatus = "live";
      }
    } catch {
      // Preserve exact linked evidence, but do not claim a complete job feed.
    }
  }
  // Keep the witness private to Node. Check it again after Zen's asynchronous response and
  // the device check; a root that still exists does not prove its tickets are still in scope.
  const isCurrent = () => {
    const current = areaScope(deskFile, area);
    return (
      current.root === root &&
      recordsEqual([...current.keys].sort(), [...keys].sort()) &&
      boardStamp === storeStamp(boardFile) &&
      panelStamp === storeStamp(panelFile)
    );
  };
  if (!isCurrent()) deny();
  for (const job of jobs) {
    const item = jobRecord(job, { acct, now, keys, root });
    if (item) projected.records.push(item);
  }
  const unique = new Map();
  for (const row of projected.records) if (!unique.has(row.id)) unique.set(row.id, row);
  return {
    records: [...unique.values()],
    panel: projected.panel,
    // Internal only, interpreted by Zen's shared-decision check, never rendered as native decisions.
    suppression: [...projected.suppressed].map((zen) => ({
      id: `zen-suppression:${zen}`,
      area,
      zen,
    })),
    panelLive,
    panelReadable,
    sources: {
      tasks: tasks === null ? "unknown" : "live",
      panel: panelLive ? "live" : "unknown",
      jobs: jobsStatus,
    },
    chatHref,
    isCurrent,
  };
}
