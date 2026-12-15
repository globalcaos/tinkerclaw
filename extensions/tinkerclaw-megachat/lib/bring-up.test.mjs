// FORK 2026-12-13 (bring-up selection): synthetic Zen Mail rows only; no mailbox, no gateway, no clock but `now`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { acknowledge, fromZenTopic, localTimeMs, selectBringUp } from "./bring-up.mjs";

const H = 3_600_000;
const NOW = Date.parse("2026-12-13T12:00:00Z"); // Sun 13:00 Madrid
const chat = {
  sessionKey: "agent:main:tinker:root-orbis",
  area: "orbis",
  private: true,
  naturalBreak: true,
};
const iso = (ms) => new Date(ms).toISOString();

const zen = (over = {}) => ({
  id: "t1",
  title: "Offer for Customer: signed copy",
  need: "reply",
  deadline: "2026-12-14",
  importance: 2,
  private: 0,
  state: "open",
  noise: 0,
  later_until: null,
  updated: iso(NOW - H),
  extra: "{}",
  ...over,
});
const cand = (row, o = {}) => fromZenTopic(row, { area: "orbis", ...o });

test("a dated Zen Mail reply is said; a routine mail is not", () => {
  const r = selectBringUp({
    candidates: [
      cand(zen()),
      cand(zen({ id: "t2", title: "Newsletter", need: "read", deadline: null })),
    ],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(r.say?.objective, "zen:t1");
  assert.match(
    r.say.line,
    /^By the way: Offer for Customer: signed copy: a reply is due before Mon 14 Dec 09:00\.$/,
  );
  assert.equal(r.why["zen:t2"], "routine");
  assert.equal(r.phone, null);
});

test("deadline before = 09:00 Madrid on the date, expiry = 23:59", () => {
  assert.equal(iso(localTimeMs("2026-12-14", 9, 0)), "2026-12-14T08:00:00.000Z");
  assert.equal(iso(localTimeMs("2026-07-14", 9, 0)), "2026-07-14T07:00:00.000Z");
});

test("repeated changes coalesce to the latest meaningful one; routine progress is silent", () => {
  const base = { objective: "obj:a", area: "orbis", title: "Panel build" };
  const r = selectBringUp({
    candidates: [
      { ...base, revision: 1, kind: "progress" },
      {
        ...base,
        revision: 2,
        kind: "result",
        verified: true,
        consequence: "live on the lab panel",
      },
      { ...base, revision: 3, kind: "progress" },
      { ...base, revision: 4, kind: "result", verified: false },
    ],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(r.say?.revision, 2);
  assert.equal(r.ledger.objectives["obj:a"].latest, 4);
  const quiet = selectBringUp({
    candidates: [{ ...base, revision: 5, kind: "progress" }],
    ledger: r.ledger,
    chat,
    now: NOW + 1,
  });
  assert.equal(quiet.say, null);
  assert.equal(quiet.why["obj:a"], "routine");
  // a new verified change of the open item replaces it at once
  const again = selectBringUp({
    candidates: [
      {
        ...base,
        revision: 6,
        kind: "result",
        verified: true,
        consequence: "and on Goku",
      },
    ],
    ledger: quiet.ledger,
    chat,
    now: NOW + 2,
  });
  assert.equal(again.say?.revision, 6);
});

test("a stale retry says nothing: same revision is glimpsed, an older one is stale", () => {
  const first = selectBringUp({
    candidates: [cand(zen())],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.ok(first.say);
  const retry = selectBringUp({
    candidates: [cand(zen())],
    ledger: first.ledger,
    chat,
    now: NOW + 5 * H,
  });
  assert.equal(retry.say, null);
  assert.equal(retry.why["zen:t1"], "glimpsed");
  const older = selectBringUp({
    candidates: [cand(zen({ updated: iso(NOW - 3 * H) }))],
    ledger: first.ledger,
    chat,
    now: NOW + 5 * H,
  });
  assert.equal(older.why["zen:t1"], "stale");
});

test("answered elsewhere closes the decision and says nothing", () => {
  const row = zen({
    id: "d1",
    need: "decide",
    title: "Pick the camera",
    deadline: "2026-12-16",
  });
  const first = selectBringUp({
    candidates: [cand(row)],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(first.persist.length, 1);
  assert.equal(first.why["zen:d1"], "deferred"); // three days out: kept in the panel, not said yet
  const answered = selectBringUp({
    candidates: [cand({ ...row, state: "waiting", updated: iso(NOW + H) })],
    ledger: first.ledger,
    chat,
    now: NOW + 2 * H,
  });
  assert.deepEqual(answered.resolve, ["zen:d1"]);
  assert.equal(answered.say, null);
  assert.equal(answered.persist.length, 0);
});

test("acknowledging the line does not close the decision", () => {
  const row = zen({
    id: "d2",
    need: "decide",
    title: "Pick the camera",
    deadline: "2026-12-14",
  });
  const first = selectBringUp({
    candidates: [cand(row)],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(first.say?.objective, "zen:d2");
  const acked = acknowledge(first.ledger, "zen:d2", first.say.revision, NOW + 1);
  const later = selectBringUp({
    candidates: [cand(row)],
    ledger: acked,
    chat,
    now: NOW + 2,
  });
  assert.equal(later.say, null);
  assert.equal(later.why["zen:d2"], "acknowledged");
  assert.equal(later.persist[0]?.objective, "zen:d2");
  assert.deepEqual(later.resolve, []);
});

test("expired items are dropped", () => {
  const r = selectBringUp({
    candidates: [cand(zen({ deadline: "2026-12-12" }))],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(r.say, null);
  assert.equal(r.why["zen:t1"], "expired");
});

test("a muted sender is never said and never phoned", () => {
  const row = zen({
    deadline: "2026-12-13",
    importance: 3,
    extra: JSON.stringify({ esc: { level: 3 } }),
  });
  const r = selectBringUp({
    candidates: [cand(row, { senderMuted: true, alertsAllowed: true })],
    ledger: null,
    chat,
    now: localTimeMs("2026-12-13", 8, 0),
  });
  assert.equal(r.say, null);
  assert.equal(r.phone, null);
  assert.equal(r.why["zen:t1"], "muted");
});

test("privacy: nothing of another area or a private topic crosses; a shared chat gets no line", () => {
  const home = {
    ...chat,
    area: "home",
    sessionKey: "agent:main:tinker:root-home",
  };
  const cross = selectBringUp({
    candidates: [cand(zen())],
    ledger: null,
    chat: home,
    now: NOW,
  });
  assert.equal(
    cross.say?.line,
    "By the way: one item in orbis needs you before Mon 14 Dec 09:00. Open that area for it.",
  );
  assert.doesNotMatch(cross.say.line, /Customer|reply/);
  const priv = selectBringUp({
    candidates: [cand(zen({ private: 1 }))],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.doesNotMatch(priv.say.line, /Customer/);
  const group = selectBringUp({
    candidates: [cand(zen())],
    ledger: null,
    chat: { ...chat, private: false },
    now: NOW,
  });
  assert.equal(group.say, null);
  const busy = selectBringUp({
    candidates: [cand(zen())],
    ledger: null,
    chat: { ...chat, naturalBreak: false },
    now: NOW,
  });
  assert.equal(busy.say, null);
  assert.equal(busy.ledger.objectives["zen:t1"].glimpsed, undefined);
});

test("at most one unacknowledged line across chats, until acknowledged or the quiet time passes", () => {
  const a = cand(zen({ id: "a", deadline: "2026-12-14" }));
  const b = cand(zen({ id: "b", title: "Rent", deadline: "2026-12-14", need: "act" }));
  const other = { ...chat, sessionKey: "agent:main:tinker:root-orbis-2" };
  const first = selectBringUp({
    candidates: [a, b],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(first.say?.objective, "zen:a");
  const blocked = selectBringUp({
    candidates: [a, b],
    ledger: first.ledger,
    chat: other,
    now: NOW + H,
  });
  assert.equal(blocked.say, null);
  const acked = acknowledge(blocked.ledger, "zen:a", first.say.revision, NOW + H);
  const next = selectBringUp({
    candidates: [a, b],
    ledger: acked,
    chat: other,
    now: NOW + H,
  });
  assert.equal(next.say?.objective, "zen:b");
  const waited = selectBringUp({
    candidates: [a, b],
    ledger: first.ledger,
    chat: other,
    now: NOW + 5 * H,
  });
  assert.equal(waited.say?.objective, "zen:b");
});

test("a dated item waits for its latest useful time; a snoozed one for its snooze", () => {
  const far = cand(zen({ deadline: "2026-12-16" }));
  assert.equal(
    selectBringUp({ candidates: [far], ledger: null, chat, now: NOW }).why["zen:t1"],
    "deferred",
  );
  const dayBefore = localTimeMs("2026-12-15", 10, 0);
  assert.equal(
    selectBringUp({ candidates: [far], ledger: null, chat, now: dayBefore }).say?.objective,
    "zen:t1",
  );
  const snoozed = cand(zen({ state: "later", later_until: iso(NOW + 3 * H) }));
  assert.equal(
    selectBringUp({ candidates: [snoozed], ledger: null, chat, now: NOW }).why["zen:t1"],
    "snoozed",
  );
});

test("phone: only a recommendation, only where alerts are already allowed, once per revision", () => {
  const row = zen({
    deadline: "2026-12-14",
    importance: 2,
    extra: JSON.stringify({ esc: { level: 3 } }),
  });
  const at = localTimeMs("2026-12-14", 8, 0);
  const off = selectBringUp({
    candidates: [cand(row)],
    ledger: null,
    chat,
    now: at,
  });
  assert.equal(off.phone, null);
  const on = selectBringUp({
    candidates: [cand(row, { alertsAllowed: true })],
    ledger: null,
    chat,
    now: at,
  });
  assert.deepEqual(on.phone, {
    objective: "zen:t1",
    revision: Date.parse(row.updated),
  });
  const twice = selectBringUp({
    candidates: [cand(row, { alertsAllowed: true })],
    ledger: on.ledger,
    chat,
    now: at + 60_000,
  });
  assert.equal(twice.phone, null);
  const early = selectBringUp({
    candidates: [cand(row, { alertsAllowed: true })],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(early.phone, null);
});

test("a snoozed item is not phoned, even inside the phone window", () => {
  const row = zen({
    state: "later",
    later_until: iso(localTimeMs("2026-12-14", 8, 30)),
    extra: JSON.stringify({ esc: { level: 3 } }),
  });
  const r = selectBringUp({
    candidates: [cand(row, { alertsAllowed: true })],
    ledger: null,
    chat,
    now: localTimeMs("2026-12-14", 8, 0),
  });
  assert.equal(r.phone, null);
  assert.equal(r.say, null);
  assert.equal(r.why["zen:t1"], "snoozed");
  assert.equal(r.ledger.objectives["zen:t1"].phoned, undefined);
});

test("a critical unacknowledged deadline gets one last reminder through a glimpse and the quiet time", () => {
  const a = cand(zen({ id: "a" })); // before Mon 09:00 Madrid
  const b = {
    objective: "obj:b",
    revision: 1,
    kind: "result",
    verified: true,
    area: "orbis",
    title: "Build",
  };
  const first = selectBringUp({
    candidates: [a],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(first.say?.objective, "zen:a");
  const other = selectBringUp({
    candidates: [a, b],
    ledger: first.ledger,
    chat,
    now: localTimeMs("2026-12-14", 6, 50),
  });
  assert.equal(other.say?.objective, "obj:b"); // quiet passed, a already glimpsed and not yet critical
  const remind = selectBringUp({
    candidates: [a, b],
    ledger: other.ledger,
    chat,
    now: localTimeMs("2026-12-14", 7, 30),
  });
  assert.equal(remind.say?.objective, "zen:a"); // inside the last window: through the glimpse and b's quiet time
  assert.equal(remind.ledger.objectives["zen:a"].reminded, a.revision);
  const again = selectBringUp({
    candidates: [a, b],
    ledger: remind.ledger,
    chat,
    now: localTimeMs("2026-12-14", 8, 30),
  });
  assert.equal(again.say, null);
  assert.equal(again.why["zen:a"], "glimpsed");
  const acked = acknowledge(other.ledger, "zen:a", a.revision, localTimeMs("2026-12-14", 7, 0));
  const none = selectBringUp({
    candidates: [a],
    ledger: acked,
    chat,
    now: localTimeMs("2026-12-14", 7, 30),
  });
  assert.equal(none.say, null);
  assert.equal(none.why["zen:a"], "acknowledged");
});

test("no immediate repeat: a first glimpse inside the last window is the reminder", () => {
  const a = cand(zen());
  const t = localTimeMs("2026-12-14", 7, 10);
  const first = selectBringUp({ candidates: [a], ledger: null, chat, now: t });
  assert.equal(first.say?.objective, "zen:t1");
  const soon = selectBringUp({
    candidates: [a],
    ledger: first.ledger,
    chat,
    now: t + 20 * 60_000,
  });
  assert.equal(soon.say, null);
  assert.equal(soon.why["zen:t1"], "glimpsed");
});

test("a newer update does not revive an expired ask, and the expired one is never phoned", () => {
  const base = { objective: "obj:x", area: "orbis", title: "Sign the order" };
  const ask = {
    ...base,
    revision: 1,
    kind: "decision",
    before: NOW - 2 * H,
    expiresAt: NOW - H,
    phoneAuthorized: true,
  };
  const open = selectBringUp({
    candidates: [{ ...ask, expiresAt: NOW + H, before: NOW + H }],
    ledger: null,
    chat,
    now: NOW - 3 * H,
  });
  assert.equal(open.persist.length, 1);
  const r = selectBringUp({
    candidates: [ask, { ...base, revision: 2, kind: "progress" }],
    ledger: open.ledger,
    chat,
    now: NOW,
  });
  assert.equal(r.say, null);
  assert.equal(r.phone, null);
  assert.equal(r.why["obj:x"], "expired");
  assert.deepEqual(r.resolve, ["obj:x"]);
  assert.equal(r.persist.length, 0);
});

test("quiet time: a new change of the open line may follow, an unrelated earlier one may not", () => {
  const a1 = {
    objective: "obj:a",
    revision: 1,
    kind: "result",
    verified: true,
    area: "orbis",
    title: "A",
  };
  const first = selectBringUp({
    candidates: [a1],
    ledger: null,
    chat,
    now: NOW,
  });
  assert.equal(first.say?.objective, "obj:a");
  const b = cand(zen({ id: "b" })); // dated, would sort first
  const r = selectBringUp({
    candidates: [{ ...a1, revision: 2 }, b],
    ledger: first.ledger,
    chat,
    now: NOW + H,
  });
  assert.equal(r.say?.objective, "obj:a");
  assert.equal(r.say.revision, 2);
  assert.equal(r.ledger.objectives["zen:b"].glimpsed, undefined);
});
