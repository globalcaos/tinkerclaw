// The brief: what one mega-chat's workers, cards and waiting decisions look like right now, in a few
// lines the voice brain can answer from. Built only from the ticket CLI's read calls (list, card list,
// need list); no model is involved, and the same input at the same clock gives the same text.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cliPath } from "./cli.mjs";

export const MAX_BRIEF_CHARS = 3000;
const LINE_CHARS = 220;
const MAX_TICKETS = 40;
const BASE_VOCAB = ["Jarvis", "TinkerClaw", "OrbisVision", "Scene", "mega-chat", "Desk1", "Spark"];

const OPEN_STEP = new Set(["going", "claimed", "parked"]);

/** A title as it should be spoken: no emoji or pictographs, single spaces. */
export function spoken(title) {
  return String(title ?? "")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}\u{20E3}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

const clip = (s, n) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const shortKey = (key) => String(key).split(":").pop();

export function ago(at, now) {
  if (!Number.isFinite(at)) return "unknown";
  const min = Math.max(0, Math.round((now - at) / 60_000));
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** The newest open (else newest) card step that names each ticket: its waiting line or its reason. */
function stepLines(cards) {
  const best = new Map();
  for (const card of cards) {
    if (card?.state === "done") continue;
    for (const s of card?.steps ?? []) {
      const key = s?.ticket?.key;
      if (!key || s.dropped) continue;
      const open = OPEN_STEP.has(s.state);
      const had = best.get(key);
      const rank = (open ? 2e15 : 0) + (Number(s.changedAt) || 0);
      if (!had || rank > had.rank) {
        const text = (s.state === "parked" && s.waitsFor) || s.reason || s.label || "";
        best.set(key, { rank, open, text, card: card.title });
      }
    }
  }
  return best;
}

const STATE_ORDER = { working: 0, open: 1, asleep: 2 };

/**
 * Pure: turn the three CLI answers into {version, text, tickets, vocab}.
 * `list`, `cards`, `needs` are the parsed JSON of `list --json`, `card list --json`, `need list --json`.
 */
export function compactBrief({ title = "", list, cards, needs }, now) {
  const allCards = Array.isArray(cards?.cards) ? cards.cards : [];
  const steps = stepLines(allCards);
  const rows = Array.isArray(list?.tickets) ? list.tickets : [];
  const counts = { working: 0, open: 0, asleep: 0 };
  const tickets = [];
  for (const t of rows) {
    if (!t?.key) continue;
    const state = t.busy ? "working" : t.tab === "open" ? "open" : "asleep";
    counts[state] += 1;
    const step = steps.get(t.key);
    if (state === "asleep" && !step?.open) continue;
    tickets.push({
      key: t.key,
      title: spoken(t.title) || shortKey(t.key),
      state,
      last: clip(spoken(step?.text ?? ""), 160),
      at: Number(t.lastActivityAt) || 0,
    });
  }
  tickets.sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] || b.at - a.at || (a.key < b.key ? -1 : 1),
  );
  tickets.length = Math.min(tickets.length, MAX_TICKETS);
  const byKey = new Map(tickets.map((t) => [t.key, t]));
  const nameOf = (key) => byKey.get(key)?.title ?? (key ? shortKey(key) : "");

  const sections = [];
  const open = Array.isArray(needs?.open) ? needs.open : [];
  sections.push({
    head: open.length
      ? `Decisions waiting for him (${open.length}):`
      : "Decisions waiting for him: none.",
    lines: open.map((n) =>
      clip(
        `- ${spoken(n.title)}${n.why ? `: ${n.why}` : ""}${n.ticket ? ` (worker: ${nameOf(n.ticket)})` : ""}`,
        LINE_CHARS,
      ),
    ),
  });
  sections.push({
    head: `Workers (${counts.working} working, ${counts.open} open, ${counts.asleep} asleep):`,
    lines: tickets.map((t) =>
      clip(
        `- [${t.state}] ${t.title} (key ${shortKey(t.key)}, ${ago(t.at, now)})${t.last ? `: ${t.last}` : ""}`,
        LINE_CHARS,
      ),
    ),
  });
  const openCards = allCards.filter((c) => c?.state !== "done");
  sections.push({
    head: openCards.length
      ? `Cards with open steps (${openCards.length}):`
      : "Cards with open steps: none.",
    lines: openCards.map((c) => {
      const s = (c.steps ?? []).filter((x) => OPEN_STEP.has(x?.state) && !x.dropped).slice(-2);
      const parts = s.map(
        (x) =>
          `${x.state}: ${x.label}${x.state === "parked" && x.waitsFor ? `, waits for ${x.waitsFor}` : ""}`,
      );
      return clip(`- ${spoken(c.title)} [${c.state}] ${parts.join("; ")}`, LINE_CHARS);
    }),
  });

  const out = [`Mega-chat: ${spoken(title) || list?.area || "unknown"}.`];
  let used = out[0].length + 1;
  for (const sec of sections) {
    out.push(sec.head);
    used += sec.head.length + 1;
    let shown = 0;
    for (const line of sec.lines) {
      // Keep room for the "+N more" note and the later section heads.
      if (used + line.length + 1 > MAX_BRIEF_CHARS - 160) break;
      out.push(line);
      used += line.length + 1;
      shown += 1;
    }
    if (shown < sec.lines.length) {
      const note = `  (+${sec.lines.length - shown} more not shown)`;
      out.push(note);
      used += note.length + 1;
    }
  }
  let text = out.join("\n");
  if (text.length > MAX_BRIEF_CHARS) text = text.slice(0, MAX_BRIEF_CHARS);
  const version = crypto.createHash("sha1").update(text).digest("hex").slice(0, 12);

  const words = [...BASE_VOCAB, spoken(title), ...tickets.map((t) => t.title)].filter(Boolean);
  const vocab = clip([...new Set(words)].join(", "), 400);
  return {
    version,
    text,
    tickets: tickets.map(({ key, title: t, state, last, at }) => ({
      key,
      title: t,
      state,
      last,
      age: ago(at, now),
    })),
    vocab,
  };
}

/** A ticket the brain named, by full key, short key or title words; null unless it is in this brief. */
export function resolveTicket(brief, ref) {
  const r = String(ref ?? "").trim();
  if (!r || !brief?.tickets?.length) return null;
  const exact = brief.tickets.find(
    (t) => t.key === r || t.key === `agent:main:${r}` || shortKey(t.key) === r,
  );
  if (exact) return exact;
  const low = spoken(r).toLowerCase();
  const byTitle = brief.tickets.filter((t) => t.title.toLowerCase() === low);
  if (byTitle.length === 1) return byTitle[0];
  const partial = brief.tickets.filter(
    (t) => low.length >= 4 && t.title.toLowerCase().includes(low),
  );
  return partial.length === 1 ? partial[0] : null;
}

const parseJson = (r) => {
  if (!r || r.code !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
};

/**
 * Cached briefs per root (default 60 s). A stale brief is served at once while one refresh runs behind it,
 * so a talk turn never waits ~5 s for `card list`. `run(args, root)` is lib/cli.mjs runTicket.
 */
export function makeBriefSource({ run, ttlMs = 60_000, now = Date.now, titleOf = () => "" }) {
  const cache = new Map();
  async function load(root) {
    const [l, c, n] = await Promise.all([
      run(["list", "--json"], root),
      run(["card", "list", "--json"], root),
      run(["need", "list", "--json"], root),
    ]);
    const list = parseJson(l);
    if (!list) throw new Error(`ticket list failed (exit ${l?.code}): ${clip(l?.stderr, 200)}`);
    return compactBrief(
      { title: titleOf(root), list, cards: parseJson(c), needs: parseJson(n) },
      now(),
    );
  }
  function refresh(root) {
    const e = cache.get(root) ?? {};
    if (!e.inflight) {
      e.inflight = load(root)
        .then((brief) => {
          cache.set(root, { at: now(), brief });
          return brief;
        })
        .finally(() => {
          const cur = cache.get(root);
          if (cur) delete cur.inflight;
        });
      cache.set(root, e);
    }
    return e.inflight;
  }
  return {
    async get(root) {
      const e = cache.get(root);
      if (e?.brief && now() - e.at < ttlMs) return e.brief;
      if (e?.brief) {
        refresh(root).catch((err) => console.error("[live-voice] brief refresh failed", err));
        return e.brief;
      }
      return refresh(root);
    },
    /** Drop the cache for a root, so the next get sees an action that just ran. */
    forget(root) {
      const e = cache.get(root);
      if (e?.brief) e.at = 0;
    },
  };
}

export function deskFile(env = process.env) {
  return (
    env.TINKER_UI_STATE || path.join(os.homedir(), ".openclaw", "data", "tinker-ui-state.json")
  );
}

/** [{area, title, root}] from the desk's area book, with the ticket CLI's own readBook and rootsOf. */
export async function loadAreas({ desk = deskFile(), cli = cliPath() } = {}) {
  const m = await import(pathToFileURL(cli).href);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(desk, "utf8"));
  } catch {
    return [];
  }
  const book = m.readBook(data);
  if (!book) return [];
  const names = new Map(book.areas.map((a) => [a?.id, a?.name]));
  return [...m.rootsOf(book)].map(([area, root]) => ({
    area,
    title: names.get(area) || area,
    root,
  }));
}
