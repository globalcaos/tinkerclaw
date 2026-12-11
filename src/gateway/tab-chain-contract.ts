// FORK 2026-10-15: a tab without a master-slave contract may not write into another
// chat — the cross-tab contract, enforced where the message
// lands. Bible tinker-ui.md §5.8AK.
//
// A message that speaks AS an agent into a chat (`⟦AGENT:<label>⟧ …`, written by converse.mjs
// and wake-on-finish.mjs) is a tab talking to another tab. Tabs only talk across a master/slave
// chain the human drew (right-click → "Set conversation slave"; the UI mirrors the pairs to
// `tinker-ui-state.json` under the choice `loop:chains`). The sender names itself with
// `fromSessionKey`; the gateway lets the message through only when sender and target are the two
// ends of one chain (or the same session), or (FORK 2026-12-05) an area's root chat and one of its own tickets.
// Everything else is refused with the fix in the error.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ChainEnd = { tabId: string; sessionKey?: string };
export type ChainPair = { master: ChainEnd; slave: ChainEnd };

type UiTab = { id?: unknown; sessionKey?: unknown };
type UiChain = {
  master?: unknown;
  slave?: unknown;
  masterKey?: unknown;
  slaveKey?: unknown;
};

/** `agent:main:` is implied on a bare key, as in loop-partner.mjs. */
function fullKey(key: string | undefined): string | undefined {
  if (!key) {
    return undefined;
  }
  return key.startsWith("agent:") ? key : `agent:main:${key}`;
}

/** The marker an agent's cross-tab message wears: `⟦AGENT⟧ …` or `⟦AGENT:label⟧ …`. */
export function isAgentTabMessage(message: string): boolean {
  return /^\s*⟦AGENT(?::[^⟧]*)?⟧/.test(message);
}

/** Resolve the saved chains to session keys. A tab's live key wins over the snapshot the chain
 *  stored when it was linked (a /clear rotates the key, not the tab). */
export function resolveChains(state: unknown): ChainPair[] {
  const s = (state ?? {}) as { tabs?: unknown; choices?: Record<string, unknown> };
  const tabs: UiTab[] = Array.isArray(s.tabs) ? (s.tabs as UiTab[]) : [];
  const keyOfTab = new Map<string, string | undefined>();
  for (const t of tabs) {
    if (typeof t?.id === "string") {
      keyOfTab.set(t.id, typeof t.sessionKey === "string" ? fullKey(t.sessionKey) : undefined);
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(String(s.choices?.["loop:chains"] ?? "[]"));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: ChainPair[] = [];
  for (const c of raw as UiChain[]) {
    if (typeof c?.master !== "string" || typeof c?.slave !== "string") {
      continue;
    }
    const masterKey =
      keyOfTab.get(c.master) ??
      (typeof c.masterKey === "string" ? fullKey(c.masterKey) : undefined);
    const slaveKey =
      keyOfTab.get(c.slave) ?? (typeof c.slaveKey === "string" ? fullKey(c.slaveKey) : undefined);
    out.push({
      master: { tabId: c.master, sessionKey: masterKey },
      slave: { tabId: c.slave, sessionKey: slaveKey },
    });
  }
  return out;
}

// FORK 2026-12-05: an area's ROOT chat (its mega-chat, the butler) and its own TICKETS may also talk, in both
// directions: the butler hands a ticket its task, the ticket's wake reaches the butler. Nothing else widens: two
// tickets do not talk to each other, a root does not reach another area, Main has no root. The reading mirrors the
// page's tinker-ui/src/areas.ts (roots, areaOfTab) and its ticket requests; the prefrontal plugin's
// butler-contract.ts holds the same reading (a plugin cannot import this module). Bible tinker-ui.md §5.8AK.

/** The area book and its neighbours, as read from the desk file and chain-requests.json. */
export type AreaView = {
  areaIds: string[];
  /** Area id → the canonical key of its root, in the book's area order. */
  roots: Map<string, string>;
  bookTabs: Record<string, unknown>;
  chats: Record<string, unknown>;
  deskTabs: UiTab[];
  /** The `op: "ticket"` requests, canonical keys. */
  ticketRequests: Array<{ masterKey: string; slaveKey: string }>;
};

/** `tinker:x` and `agent:main:tinker:x` are one session; the book keys every chat by the long form. */
export function canonKey(key: string): string {
  const k = key.trim();
  return !k || k.startsWith("agent:") ? k : `agent:main:${k}`;
}

/** The home chat is never a ticket: no request can hand it to a root, tab open or closed. */
const HOME_CHAT_KEY = "agent:main:main";
const TICKET_REQUEST_TTL_MS = 24 * 60 * 60_000;

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const own = (o: Record<string, unknown>, k: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;

/** The book counts only when the switch is on and it lists areas; anything else: no root, no ticket. */
export function resolveAreaView(
  state: unknown,
  requests: unknown,
  now: number = Date.now(),
): AreaView | null {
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
  const areaIds = (book.areas as unknown[]).flatMap((a) =>
    isRecord(a) && typeof a.id === "string" ? [a.id] : [],
  );
  const rawRoots = isRecord(book.roots) ? book.roots : {};
  const roots = new Map<string, string>();
  const taken = new Set<string>();
  for (const id of areaIds) {
    const v = id === "main" ? undefined : own(rawRoots, id);
    const key = typeof v === "string" ? canonKey(v) : "";
    if (key && !taken.has(key) && !roots.has(id)) {
      taken.add(key);
      roots.set(id, key);
    }
  }
  const list = isRecord(requests) && Array.isArray(requests.requests) ? requests.requests : [];
  // A request the page has not filed within a day is stale (the page server drops it at the same age,
  // CHAIN_REQUEST_TTL_MS): it no longer opens a pair. A request with no readable time counts as fresh.
  const stale = (at: unknown): boolean => {
    const t = typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : Number.NaN;
    return Number.isFinite(t) && now - t > TICKET_REQUEST_TTL_MS;
  };
  const ticketRequests = (list as unknown[]).flatMap((r) =>
    isRecord(r) &&
    r.op === "ticket" &&
    !stale(r.at) &&
    typeof r.masterKey === "string" &&
    typeof r.slaveKey === "string"
      ? [{ masterKey: canonKey(r.masterKey), slaveKey: canonKey(r.slaveKey) }]
      : [],
  );
  return {
    areaIds,
    roots,
    bookTabs: isRecord(book.tabs) ? book.tabs : {},
    chats: isRecord(book.chats) ? book.chats : {},
    deskTabs: Array.isArray(s.tabs) ? (s.tabs as UiTab[]) : [],
    ticketRequests,
  };
}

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

function areaOfSession(view: AreaView, key: string): string {
  const a = own(view.chats, canonKey(key));
  return typeof a === "string" && view.areaIds.includes(a) ? a : "main";
}

function areaOfChat(view: AreaView, key: string): string {
  const k = canonKey(key);
  const tab = view.deskTabs.find(
    (t) => typeof t?.sessionKey === "string" && canonKey(t.sessionKey) === k,
  );
  if (!tab) {
    return areaOfSession(view, k);
  }
  const byTab = typeof tab.id === "string" ? own(view.bookTabs, tab.id) : undefined;
  return typeof byTab === "string" && view.areaIds.includes(byTab) ? byTab : areaOfSession(view, k);
}

/** Is `key` a ticket of the root `rootKey`: filed in its area by the book, or a new chat a request names. */
export function isTicketOf(view: AreaView | null, key: string, rootKey: string): boolean {
  if (!view) {
    return false;
  }
  const k = canonKey(key);
  const r = canonKey(rootKey);
  const area = rootAreaOf(view, r);
  if (!area || !k || k === r || rootAreaOf(view, k) !== null) {
    return false;
  }
  if (areaOfChat(view, k) === area) {
    return true;
  }
  const open = view.deskTabs.some(
    (t) => typeof t?.sessionKey === "string" && canonKey(t.sessionKey) === k,
  );
  return (
    !open &&
    k !== HOME_CHAT_KEY &&
    own(view.chats, k) === undefined &&
    view.ticketRequests.some((q) => q.masterKey === r && q.slaveKey === k)
  );
}

export type ContractVerdict = { ok: true } | { ok: false; reason: string };

/** Pure decision. `fromKey` is who says it, `toKey` is whose chat it lands in. */
export function checkTabContract(params: {
  fromKey: string | undefined;
  toKey: string;
  chains: ChainPair[];
  /** The area book's reading (loadAreaView); absent or null: only the chain rule applies. */
  areas?: AreaView | null;
}): ContractVerdict {
  const from = fullKey(params.fromKey);
  const to = fullKey(params.toKey);
  if (!from) {
    return {
      ok: false,
      reason:
        "an agent message into another chat must say who sends it (fromSessionKey); anonymous " +
        "agent text may not enter a chat",
    };
  }
  if (from === to) {
    return { ok: true };
  }
  const paired = params.chains.some(
    (c) =>
      (c.master.sessionKey === from && c.slave.sessionKey === to) ||
      (c.slave.sessionKey === from && c.master.sessionKey === to),
  );
  if (paired) {
    return { ok: true };
  }
  const areas = params.areas ?? null;
  if (areas && (isTicketOf(areas, params.toKey, from) || isTicketOf(areas, from, params.toKey))) {
    return { ok: true };
  }
  const rootArea = areas ? rootAreaOf(areas, from) : null;
  if (rootArea) {
    return {
      ok: false,
      reason:
        `${to} is not a ticket of ${from}, the root chat of the area "${rootArea}": a root chat may only ` +
        `talk into its own area's chats. Move the chat into that area on the page, or open a ticket with ` +
        `the ticket tool (scripts/openclaw-ticket.mjs open)`,
    };
  }
  return {
    ok: false,
    reason:
      `no master-slave contract between ${from} and ${to}: a tab may only talk into its own ` +
      `chain partner. Chain the two tabs (right-click a tab → "Set conversation slave"), or ` +
      `keep the work in your own tab`,
  };
}

export function defaultUiStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.TINKER_UI_STATE || path.join(os.homedir(), ".openclaw", "data", "tinker-ui-state.json")
  );
}

/** Read the mirrored UI state; a missing or corrupt file means "no chains" (so: refuse). */
export function loadChains(statePath: string = defaultUiStatePath()): ChainPair[] {
  try {
    return resolveChains(JSON.parse(fs.readFileSync(statePath, "utf8")));
  } catch {
    return [];
  }
}

/** The ticket requests live beside the desk file, so one path seam covers both. */
export function chainRequestsPath(statePath: string): string {
  return path.join(path.dirname(statePath), "chain-requests.json");
}

/** Read the area book and the ticket requests. A missing or corrupt desk file: null (no root, no ticket); a
 *  missing or corrupt requests file: no request. */
export function loadAreaView(statePath: string = defaultUiStatePath()): AreaView | null {
  let state: unknown;
  try {
    state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
  let requests: unknown;
  try {
    requests = JSON.parse(fs.readFileSync(chainRequestsPath(statePath), "utf8"));
  } catch {
    requests = undefined;
  }
  return resolveAreaView(state, requests);
}
