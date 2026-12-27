/** Owner-scoped Worlds bridge. Zen owns the communication inventory, the panel owns decisions, and the
 * desk-local overlay owns only explicit project links. No source text is stored twice. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { rootedAreas } from "./megachat-reminder.mjs";
import {
  dismissItem,
  isAreaId,
  pendingDirFor,
  readArea,
  reopenItem,
  restoreItem,
} from "./pending-decisions.mjs";
import { applyNoticeState, onWorldQuiet } from "./zen-notice.mjs";
import { readWorldRecords } from "./zen-records.mjs";

const ROUTE = "/api/zen-worlds";
const MAX_BODY = 24 * 1024;
const MAX_BATCH_BODY = 20 * 1024;
const HOUR = 60 * 60 * 1000;
const ACTIONS = new Map(
  Object.entries({
    snapshot: [],
    detail: ["id"],
    move: ["id", "project"],
    undoMove: ["id"],
    batchMove: ["id", "revision", "ids", "project"],
    undoBatch: ["id"],
    topicEdit: ["id", "revision", "op", "target", "ids", "name"],
    undoTopic: ["id", "revision"],
    dismiss: ["id"],
    undoDismiss: ["id"],
    chat: ["id", "text", "object"],
    approve: ["id", "revision"],
    link: ["id", "revision", "project"],
    undoLink: ["id", "revision"],
    ack: ["id", "revision"],
    snooze: ["id", "revision"],
    answer: ["id", "revision", "option"],
    dismissDecision: ["id", "revision"],
    undoDecision: ["id", "revision", "at"],
  }),
);
const BATCH = new Set(["batchMove", "undoBatch"]);
const TOPIC = new Set(["topicEdit", "undoTopic"]);
const TOPIC_FIELDS = new Map([
  ["merge", ["target"]],
  ["split", ["ids", "name"]],
  ["move", ["target", "ids"]],
  ["exclude", ["ids"]],
]);
const OVERLAY = new Set(["link", "undoLink", "ack", "snooze"]);
const PANEL = new Set(["answer", "dismissDecision", "undoDecision"]);
const DEFAULT_AREAS = { work: "orbis", personal: "family" }; // decide.AREAS
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const owns = (o, k) => Object.hasOwn(o, k);
const identifier = (v) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}$/.test(v);
const digest = (...v) => crypto.createHash("sha256").update(JSON.stringify(v)).digest("hex");
const fail = (error, extra) => ({ ok: false, error, ...extra });

function send(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function ownOrigin(req) {
  const raw = req.headers.origin;
  if (typeof raw !== "string") return false;
  try {
    const origin = new URL(raw);
    return (
      ["http:", "https:"].includes(origin.protocol) &&
      origin.origin === raw &&
      origin.host === req.headers.host
    );
  } catch {
    return false;
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size <= MAX_BODY) chunks.push(buf);
  }
  if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { code: "BODY_LIMIT" });
  return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")), size };
}

function validTopicRequest(body) {
  const { act, id, revision, op, target, ids, name } = body;
  if (!owns(body, "acct") || !/^[0-9a-f]{64}$/.test(revision) || revision.length !== 64)
    return false;
  if (act === "undoTopic") return /^[0-9a-f]{32}$/.test(id) && id.length === 32;
  const fields = TOPIC_FIELDS.get(op);
  const topicId = (v) => typeof v === "string" && /^[a-z0-9-]{1,80}$/.test(v) && v === v.trim();
  if (
    !fields ||
    !topicId(id) ||
    (id === "unplaced" && (op === "merge" || op === "exclude")) ||
    ["target", "ids", "name"].some((field) => owns(body, field) !== fields.includes(field))
  )
    return false;
  if (fields.includes("target") && (!topicId(target) || target === id || target === "unplaced"))
    return false;
  if (
    fields.includes("ids") &&
    (!Array.isArray(ids) ||
      !ids.length ||
      ids.length > 100 ||
      !ids.every((v) => identifier(v) && v.trim() === v) ||
      new Set(ids).size !== ids.length)
  )
    return false;
  return (
    !fields.includes("name") ||
    (typeof name === "string" &&
      name.trim() &&
      [...name].length <= 80 &&
      !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name))
  );
}

function requestOf(body) {
  if (!isObj(body)) return null;
  const { act = "snapshot", acct = "work", id, project, revision, option, at, text, object } = body;
  const fields = ACTIONS.get(act);
  if (
    !fields ||
    !isAreaId(acct) ||
    Object.keys(body).some((k) => k !== "act" && k !== "acct" && !fields.includes(k))
  )
    return null;
  if (fields.includes("id") && !identifier(id)) return null;
  if (fields.includes("project") && project !== null && !identifier(project)) return null;
  if (fields.includes("revision") && !identifier(revision)) return null;
  if (BATCH.has(act) && (!owns(body, "acct") || id.trim() !== id)) return null;
  if (act === "batchMove") {
    const { ids } = body;
    if (
      !/^[A-Za-z0-9][A-Za-z0-9-]{0,255}$/.test(id) ||
      !/^[0-9a-f]{32,64}$/.test(revision) ||
      revision.trim() !== revision ||
      !identifier(project) ||
      project.trim() !== project ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 100 ||
      !ids.every((v) => identifier(v) && v.trim() === v) ||
      new Set(ids).size !== ids.length
    )
      return null;
  }
  if (TOPIC.has(act) && !validTopicRequest(body)) return null;
  if (act === "answer" && (!Number.isInteger(option) || option < 0)) return null;
  if (act === "undoDecision" && !Number.isFinite(exactTime(at))) return null;
  if (
    act === "chat" &&
    (typeof text !== "string" || !text.trim() || (object !== undefined && !identifier(object)))
  )
    return null;
  return {
    act,
    acct,
    ...Object.fromEntries(fields.filter((k) => owns(body, k)).map((k) => [k, body[k]])),
  };
}

function load(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function authorize(deskFile, settingsFile, acct) {
  const desk = load(deskFile);
  const cfg = load(settingsFile);
  if (!isObj(cfg)) throw new Error("settings unavailable");
  const areas = new Map(rootedAreas(desk).map((a) => [a.id, a.rootKey]));
  const accounts = cfg.accounts;
  const map = cfg.decide_areas;
  const routes = isObj(map) && Object.keys(map).length ? map : DEFAULT_AREAS;
  if (!isObj(accounts) || (map && !isObj(map))) return null;
  const allowed = Object.keys(accounts).filter(
    (k) => isAreaId(k) && isObj(accounts[k]) && owns(routes, k) && areas.has(routes[k]),
  );
  return allowed.includes(acct)
    ? { user: "owner", area: routes[acct], accounts: allowed, root: areas.get(routes[acct]) }
    : null;
}

function commit(file, doc) {
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(doc)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// A second server process must not apply the same link revision concurrently.
function locked(file, fn) {
  let fd;
  try {
    fd = fs.openSync(`${file}.lock`, "wx", 0o600);
  } catch (e) {
    if (e.code === "EEXIST") return fail("This changed or is busy. Refresh and retry.");
    throw e;
  }
  try {
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(`${file}.lock`);
  }
}

function readOverlay(file) {
  try {
    const data = load(file);
    if (data?.v === 1 && isObj(data.links)) return data;
    throw new Error("invalid overlay");
  } catch (e) {
    if (e.code === "ENOENT") return { v: 1, links: {}, undo: null };
    throw e;
  }
}

function exactTime(v) {
  // Date-only evidence may be shown, but never invent a time zone or time of day to make it urgent.
  const m =
    typeof v === "string" &&
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.exec(v);
  if (!m || +m[4] > 23 || +m[5] > 59 || +m[6] > 59) return NaN;
  const date = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  return date.getUTCMonth() + 1 === +m[2] && date.getUTCDate() === +m[3] ? Date.parse(v) : NaN;
}

function compose(snapshot, feed, overlay, area, tick) {
  const projects = new Set(snapshot.projects.map((p) => p.id));
  const topics = new Map((snapshot.inventory ?? []).map((r) => [r.id, r]));
  const records = new Map();
  for (const r of feed.records) {
    if (!identifier(r?.id) || typeof r.revision !== "string" || records.has(r.id)) continue;
    const d = r.decision;
    if (d && d.area !== area) continue;
    // Association by explicit exact source IDs only. Neither title similarity nor other projects' dates count.
    const topic = topics.get(r.topic);
    if (r.topic && !topic) continue; // a private, absent or revoked topic cannot keep a linkable proxy record
    const link = owns(overlay.links, r.id) ? overlay.links[r.id] : null;
    const target = link && !link.inherited ? link.project : (topic?.project ?? r.project);
    const project = projects.has(target) ? target : null;
    const evidence = d
      ? { deadline: d.before, source: "Pending panel", id: r.id }
      : topic?.active === true && typeof topic.deadline === "string" && topic.deadline
        ? { deadline: topic.deadline, source: topic.source || "Zen Mail", id: topic.id }
        : { deadline: r.deadline ?? null, source: r.kind, id: r.id };
    const deadline = exactTime(evidence.deadline);
    const quiet = d?.quiet === true;
    const revision = digest(r.revision, project, link, evidence);
    records.set(r.id, {
      ...r,
      project,
      revision,
      ...(evidence.deadline
        ? { deadline: evidence.deadline, deadlineSource: evidence.source }
        : {}),
      ...(d
        ? {
            decision: {
              ...d,
              quiet,
              urgent: Boolean(
                !quiet &&
                project &&
                feed.panelReadable &&
                r.status === "live" &&
                d.status === "open" &&
                deadline > tick &&
                deadline - tick <= 24 * HOUR,
              ),
            },
          }
        : {}),
    });
  }
  const last = overlay.undo && records.get(overlay.undo.id);
  const undoLink =
    last && last.revision === overlay.undo.revision
      ? { id: last.id, revision: last.revision }
      : null;
  return { records, projects, undoLink };
}

function changeDecision(deskFile, area, req, record, items, tick) {
  const id = record.decision.id;
  const expected = items.find((row) => row.id === id && row.area === area);
  const dir = pendingDirFor(deskFile);
  if (
    !expected ||
    expected.state !== record.decision.status ||
    (expected.round ?? 0) !== record.decision.round
  )
    return fail("Decision changed. Refresh first.");
  if (req.act === "undoDecision") {
    const r =
      expected.state === "answered"
        ? reopenItem(dir, area, id, req.at, tick)
        : expected.state === "dismissed"
          ? restoreItem(dir, area, id, tick, req.at)
          : null;
    return r?.ok ? { ok: true } : fail("Decision changed. Refresh first.");
  }
  if (expected.state !== "open") return fail("Decision changed. Refresh first.");
  const r = dismissItem(dir, area, id, tick, { at: expected.at, round: expected.round ?? 0 });
  return r.ok ? { ok: true, at: r.item.dismissed.at } : fail("Decision changed. Refresh first.");
}

export function createZenBridge({
  deskFile,
  isOwner,
  zenPort,
  settingsFile,
  jobRoot,
  readRecords = readWorldRecords,
  now = Date.now,
}) {
  const base = `http://127.0.0.1:${Number(zenPort)}`;
  const overlayDir = path.join(path.dirname(deskFile), "zen-worlds");
  async function zen(input, scope) {
    const response = await fetch(`${base}/api/worlds?worlds=1`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(input.act === "chat" ? 60_000 : 12_000),
      headers: { "Content-Type": "application/json", Origin: base, "X-Zen-Internal": "worlds-v1" },
      body: JSON.stringify({ ...input, scope }),
    });
    if (!response.ok) return fail("Worlds is unavailable.");
    const data = await response.json();
    return data?.ok === true ? data : fail("Worlds could not complete this request.");
  }

  async function handle(req, res, url) {
    if (req.url !== ROUTE || (url && (url.pathname !== ROUTE || url.search || url.hash)))
      return send(res, 404, fail("Not found."));
    if (req.method !== "POST") return send(res, 405, fail("POST required."));
    if (
      !ownOrigin(req) ||
      (req.headers["sec-fetch-site"] !== undefined &&
        req.headers["sec-fetch-site"] !== "same-origin") ||
      req.headers["x-tinker-seat"] !== undefined ||
      req.headers["x-tinker-action"] !== "zen-worlds"
    )
      return send(res, 403, fail("Owner Worlds page only."));
    if (
      typeof req.headers["content-type"] !== "string" ||
      req.headers["content-type"].split(";")[0].trim().toLowerCase() !== "application/json"
    )
      return send(res, 415, fail("JSON required."));
    try {
      if ((await isOwner(req)) !== true) return send(res, 403, fail("Owner Worlds page only."));
      let input;
      try {
        const { body, size } = await readBody(req);
        if ((BATCH.has(body?.act) || TOPIC.has(body?.act)) && size > MAX_BATCH_BODY)
          return send(res, 413, fail("Invalid Worlds request."));
        input = requestOf(body);
      } catch (e) {
        return send(res, e.code === "BODY_LIMIT" ? 413 : 400, fail("Invalid Worlds request."));
      }
      if (!input) return send(res, 400, fail("Invalid Worlds request."));
      const { acct, act } = input;
      const auth = authorize(deskFile, settingsFile, acct);
      if (!auth) return send(res, 403, fail("Account unavailable."));
      if (act === "approve")
        return send(res, 403, fail("Mailbox approval is not available in Worlds."));
      const current = (owner, feed) => {
        if (owner !== true || digest(authorize(deskFile, settingsFile, acct)) !== digest(auth))
          return send(res, 403, fail("Account unavailable."));
        if (!feed.isCurrent()) return send(res, 409, fail("Worlds changed. Refresh first."));
        return true;
      };
      const tick = now();
      const feed = await readRecords({
        deskFile,
        user: auth.user,
        area: auth.area,
        acct,
        jobRoot,
        now: tick,
      });
      if (current(await isOwner(req), feed) !== true) return;
      const scope = {
        user: auth.user,
        area: auth.area,
        accounts: auth.accounts,
        panel: [...feed.panel, ...feed.suppression],
        panelLive: feed.panelLive === true,
      };
      if (act !== "snapshot" && !PANEL.has(act) && !OVERLAY.has(act)) {
        const result = await zen(input, scope);
        if (current(await isOwner(req), feed) !== true) return;
        if (act === "detail" && result.ok) result.canApprove = false;
        return send(res, result.ok ? 200 : 409, result);
      }
      const snapshot = await zen({ act: "snapshot", acct }, scope);
      if (current(await isOwner(req), feed) !== true) return;
      if (!snapshot.ok) return send(res, 503, snapshot);
      const file = path.join(overlayDir, `${auth.user}-${digest(auth.area, acct)}.json`);
      if (act === "snapshot") {
        const sources = Object.fromEntries(
          Object.entries(feed.sources ?? {}).map(([k, status]) => [
            k,
            typeof status === "string"
              ? {
                  status,
                  at:
                    snapshot.sources?.[k]?.status === status
                      ? (snapshot.sources[k].at ?? null)
                      : null,
                }
              : status,
          ]),
        );
        const view = compose(snapshot, feed, readOverlay(file), auth.area, now());
        const records = applyNoticeState({
          deskFile,
          area: scope.area,
          records: [...view.records.values()],
          now: tick,
        });
        return send(res, 200, {
          ...snapshot,
          accounts: auth.accounts,
          area: auth.area,
          chatHref: feed.chatHref,
          canWriteDraft: false,
          records,
          sources: { ...snapshot.sources, ...sources },
          undoLink: view.undoLink,
        });
      }
      const dir = pendingDirFor(deskFile);
      const witness = PANEL.has(act) && act !== "answer" ? readArea(dir, auth.area).items : null;
      fs.mkdirSync(overlayDir, { recursive: true, mode: 0o700 });
      const result = locked(file, () => {
        if (!feed.isCurrent()) return fail("Worlds changed. Refresh first.");
        const overlay = readOverlay(file);
        const view = compose(snapshot, feed, overlay, auth.area, now());
        const rec = view.records.get(input.id);
        if (!rec || rec.revision !== input.revision || rec.status !== "live")
          return fail("Record changed or is unavailable. Refresh first.");
        if (PANEL.has(act)) {
          if (!rec.decision || !feed.panelReadable) return fail("Pending panel unavailable.");
          if (act === "answer") {
            if (rec.decision.status !== "open" || !rec.decision.options[input.option])
              return fail("Decision changed. Refresh first.");
            // The browser's native panel owns dispatch plus idempotency. Do not close the row here.
            return fail("Choose your answer in the original pending panel. Nothing was sent.", {
              href: rec.href ?? feed.chatHref,
            });
          }
          return changeDecision(deskFile, auth.area, input, rec, witness, tick);
        }
        if (act === "link") {
          if (input.project !== null && !view.projects.has(input.project))
            return fail("Project unavailable.");
          const previous = owns(overlay.links, rec.id) ? overlay.links[rec.id] : null;
          overlay.links[rec.id] = { project: input.project, token: crypto.randomUUID() };
          const changed = compose(snapshot, feed, overlay, auth.area, now()).records.get(rec.id);
          overlay.undo = { id: rec.id, revision: changed.revision, previous };
        } else if (act === "undoLink") {
          if (view.undoLink?.id !== rec.id) return fail("Link changed. Refresh first.");
          const previous = overlay.undo.previous;
          if (previous?.project != null && !view.projects.has(previous.project))
            return fail("Previous project unavailable.");
          // A fresh revision bars replay of the exact pre-link click.
          overlay.links[rec.id] = {
            project: previous?.project ?? null,
            inherited: !previous || previous.inherited === true,
            token: crypto.randomUUID(),
          };
          overlay.undo = null;
        } else {
          if (rec.decision?.status !== "open" || !feed.panelReadable)
            return fail("Decision changed. Refresh first.");
          return onWorldQuiet({ deskFile, area: auth.area, record: rec, now: now(), act });
        }
        commit(file, overlay);
        return { ok: true };
      });
      return send(res, result.ok ? 200 : 409, result);
    } catch {
      console.error("[zen-worlds] bridge request failed");
      return send(res, 503, fail("Worlds is unavailable."));
    }
  }
  return { handle };
}
