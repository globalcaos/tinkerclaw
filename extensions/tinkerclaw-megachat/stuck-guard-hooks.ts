// FORK 2026-12-14 (stuck guard; the owner wants tasks never to get stuck in the first place). The hooks of
// lib/stuck-guard.mjs, which holds the rules and says why each exists:
//
//   before_prompt_build, root of an area: the claimed steps waiting for its check (the waking ticket's first) and
//     the guard's notes since its last turn (cause 1, and "tell the butler" for causes 2 and 3).
//   agent_end, ticket of an area:
//     success: a step of this ticket still going and nothing runs -> the ticket is woken once per step (cause 2).
//     failure: resumed once in 6 h on an admitted route; a GPT reasoning-hydration error is pinned to Sonnet first,
//       when the Claude seat has a window open (cause 3).
//   agent_end, root of an area: the turn armed a ticket wake and ended silent (NO_REPLY or empty) -> one visible line
//     is written into the root's chat: what started, in which ticket (a mega-chat root, 06:59).
//   subagent_ended, parent a Tinker chat: the child's end is kept until the parent runs a turn; every ORPHAN_EVERY_MS
//     a parent with nothing running, no turn since and a child end older than the grace is woken once (cause 6).
//
// TIMING. agent_end is a void hook with a time limit, so its work runs on timers after it returns. The first check
// comes 4 s after the end, inside the wake watcher's 8 s settle (wake-on-finish.mjs): a nudged or resumed ticket is
// seen running again and the watcher wakes the butler after THAT turn, once. A ticket still marked running is checked
// again at 12 s and 30 s; after that the reminder's sweep is the net.
//
// FAIL OPEN: a missing desk file, an unreadable board, a refused send: logged, nothing else happens.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { ticketContractFor } from "./butler-contract.js";
import { rootedAreas } from "./lib/megachat-reminder.mjs";
import * as G from "./lib/stuck-guard.mjs";
import { boardFeed, readBoard, taskCardsDirFor } from "./lib/task-cards.mjs";
import type { LiveOf } from "./lib/task-cards.mjs";

export const SONNET_PIN = "claude-code/claude-sonnet-5-5";
const CHECKS_MS = [4_000, 12_000, 30_000];
/** How often the kept child ends are looked at (cause 6); also the first look after a gateway start. */
export const ORPHAN_EVERY_MS = 5 * 60_000;

type CallGateway = (req: {
  method: string;
  params: Record<string, unknown>;
  timeoutMs?: number;
}) => Promise<unknown>;

type Area = { id: string; name: string; rootKey: string };
export type Role = { kind: "root" | "ticket"; area: Area } | null;

export type GuardDeps = {
  log: { info?: (s: string) => void; warn?: (s: string) => void };
  callGateway: CallGateway;
  liveness: { at(now: number): LiveOf };
  ticketCli: string;
  deskFile?: string;
  wakeDir?: string;
  seatRoom?: () => Promise<boolean | null>;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => void;
  /** FORK 2026-12-22 (docket clearing): asked once a ticket's turn ends; index.ts runs cli/docket-clear.mjs. */
  clearArea?: (areaId: string) => void;
};

const defaultDesk = () => path.join(os.homedir(), ".openclaw", "data", "tinker-ui-state.json");
const defaultWakeDir = () =>
  path.join(process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw"), "ticket-wakes");

function readAreas(deskFile: string): Area[] {
  try {
    return rootedAreas(JSON.parse(fs.readFileSync(deskFile, "utf8")));
  } catch {
    return [];
  }
}

/** Root of an area, ticket of an area (a card step names it, else the desk's ticket contract), or null. */
export function roleOf(key: string, deskFile: string, areas: Area[] = readAreas(deskFile)): Role {
  if (!key || key.includes(":subagent:")) {
    return null;
  }
  const root = areas.find((a) => a.rootKey === key);
  if (root) {
    return { kind: "root", area: root };
  }
  const dir = taskCardsDirFor(deskFile);
  for (const a of areas) {
    try {
      if (readBoard(dir, a.id).cards.some((c) => c.steps.some((s) => s.ticket?.key === key))) {
        return { kind: "ticket", area: a };
      }
    } catch {}
  }
  const tc = ticketContractFor(key);
  const a = tc ? areas.find((x) => x.id === tc.areaId) : undefined;
  return a ? { kind: "ticket", area: a } : null;
}

function feedOf(deskFile: string, areas: Area[], area: string, now: number, live: LiveOf) {
  return boardFeed({
    dir: taskCardsDirFor(deskFile),
    areas,
    area,
    now,
    live,
    familiesOf: () => null,
  });
}

/** The text of the last assistant message among an agent_end event's messages. */
export function lastAssistantText(messages: unknown): string {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i] as { role?: string; content?: unknown; text?: unknown };
    if (m?.role !== "assistant") {
      continue;
    }
    if (typeof m.content === "string") {
      return m.content;
    }
    if (Array.isArray(m.content)) {
      return m.content
        .map((b: { type?: string; text?: string }) => (b?.type === "text" ? (b.text ?? "") : ""))
        .join("");
    }
    return typeof m.text === "string" ? m.text : "";
  }
  return "";
}

function readWakes(dir: string): G.WakeRecordLike[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    try {
      return [JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as G.WakeRecordLike];
    } catch {
      return [];
    }
  });
}

function defaultSeatRoom(): Promise<boolean | null> {
  const script =
    process.env.OPENCLAW_SEAT_ROOM_SCRIPT ||
    path.join(os.homedir(), ".openclaw", "workspace", "scripts", "claude-seat-vault.py");
  if (!fs.existsSync(script)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    execFile("python3", ["-I", script, "room"], { timeout: 8000 }, (err) => {
      const code = (err as { code?: unknown } | null)?.code;
      resolve(!err ? true : code === 1 ? false : null);
    });
  });
}

/** One ticket's turn ended well: wake it once per step still going with nothing running (cause 2). */
export async function afterTicketTurn(key: string, role: Role & {}, d: Required<GuardDeps>) {
  const now = d.now();
  const l = d.liveness.at(now)(key);
  if (l.busy !== false || l.job) {
    return "busy";
  }
  const areas = readAreas(d.deskFile);
  const going = G.goingStepsOf(
    feedOf(d.deskFile, areas, role.area.id, now, d.liveness.at(now)),
    key,
  );
  if (!going.length) {
    return "nothing-going";
  }
  const fresh = G.stepsToNudge(going, key, G.readGuard(d.deskFile), now);
  if (!fresh.length) {
    const told = G.nudgeKey(key, "*", "told");
    if (
      G.stepsToNudge([{ card: "*", step: "told", label: "" }], key, G.readGuard(d.deskFile), now)
        .length
    ) {
      G.changeGuard(d.deskFile, (g) => void (g.nudged[told] = now), now);
      G.addNote(
        d.deskFile,
        role.area.rootKey,
        `${key} ended again with ${going.map((s) => `${s.card} ${s.step}`).join(", ")} still going after its one wake: push it with a brief, or park it.`,
        now,
      );
    }
    return "already-nudged";
  }
  if (!G.sendingOn(d.deskFile)) {
    G.changeGuard(
      d.deskFile,
      (g) => fresh.forEach((s) => void (g.nudged[G.nudgeKey(key, s.card, s.step)] = now)),
      now,
    );
    G.addNote(
      d.deskFile,
      role.area.rootKey,
      `${key} ended with ${fresh.map((s) => `${s.card} ${s.step}`).join(", ")} still going and nothing running; not woken: the guard's sending is off.`,
      now,
    );
    d.log.info?.(`[stuck-guard] send off: not nudging ${key} steps=${fresh.length}`);
    return "send-off";
  }
  await d.callGateway({
    method: "sessions.send",
    params: {
      key,
      message: G.nudgeMessage(fresh, d.ticketCli),
      idempotencyKey: `stuck-nudge-${key}-${now}`,
      fromSessionKey: role.area.rootKey,
    },
    timeoutMs: 60_000,
  });
  G.changeGuard(
    d.deskFile,
    (g) => {
      for (const s of fresh) {
        g.nudged[G.nudgeKey(key, s.card, s.step)] = now;
      }
    },
    now,
  );
  G.addNote(
    d.deskFile,
    role.area.rootKey,
    `woke ${key} once: ${fresh.map((s) => `${s.card} ${s.step}`).join(", ")} still going and nothing ran after its turn.`,
    now,
  );
  d.log.info?.(`[stuck-guard] nudged ${key} steps=${fresh.length}`);
  return "nudged";
}

/** One ticket's turn failed: resume it once on an admitted route, then tell the butler (cause 3). */
export async function afterTicketFailure(
  key: string,
  error: string,
  role: Role & {},
  d: Required<GuardDeps>,
) {
  const now = d.now();
  const l = d.liveness.at(now)(key);
  if (l.busy !== false || l.job) {
    return "busy";
  }
  const kind = G.errorKind(error);
  const planned = G.resumePlan({
    error,
    pinned: typeof l.pin === "string" ? l.pin : "",
    seatRoom: kind === "hydration" ? await d.seatRoom() : null,
    lastResumedAt: G.readGuard(d.deskFile).resumed[key],
    now,
    sonnet: SONNET_PIN,
  });
  const plan = G.sendingOn(d.deskFile)
    ? planned
    : { ...planned, act: "tell" as const, why: "the guard's sending is off" };
  if (plan.act === "pin-and-resend" && plan.pin) {
    await d.callGateway({
      method: "sessions.patch",
      params: { key, model: plan.pin },
      timeoutMs: 30_000,
    });
  }
  if (plan.act !== "tell") {
    await d.callGateway({
      method: "sessions.send",
      params: {
        key,
        message: G.resumeMessage(error),
        idempotencyKey: `stuck-resume-${key}-${now}`,
        fromSessionKey: role.area.rootKey,
      },
      timeoutMs: 60_000,
    });
    G.changeGuard(d.deskFile, (g) => void (g.resumed[key] = now), now);
  }
  G.addNote(
    d.deskFile,
    role.area.rootKey,
    `${key} failed (${plan.kind}): ${error.replace(/\s+/g, " ").slice(0, 160)}. ${
      plan.act === "tell"
        ? `Not resumed: ${plan.why}. It is yours to resend or park.`
        : `Resumed once${plan.act === "pin-and-resend" ? ` on ${plan.pin}` : ""} (${plan.why}).`
    }`,
    now,
  );
  d.log.info?.(
    `[stuck-guard] ticket failure ${key} kind=${plan.kind} act=${plan.act} why=${plan.why}`,
  );
  return plan.act;
}

/** A root's turn ended silent after it armed ticket wakes: write the one visible line itself (addendum 06:59). */
export async function afterRootTurn(
  key: string,
  reply: string,
  durationMs: number,
  d: Required<GuardDeps>,
) {
  if (!G.isSilentReply(reply)) {
    return "spoke";
  }
  const now = d.now();
  const armed = G.wakesArmedInTurn(readWakes(d.wakeDir), key, now - durationMs, now);
  if (!armed.length) {
    return "no-ticket-started";
  }
  await d.callGateway({
    method: "chat.inject",
    params: { sessionKey: key, message: G.startedLine(armed), label: "🧭 Stuck guard" },
    timeoutMs: 30_000,
  });
  d.log.warn?.(
    `[stuck-guard] root ${key} ended silent after starting ${armed.length} ticket(s); line posted`,
  );
  return "posted";
}

/**
 * Cause 6: the parents whose sub-agents ended and who ran no turn since. A parent still running (its own turn or
 * other children) waits for the next look; a parent that ran drops its kept ends; the rest is woken once.
 */
export async function checkOrphans(
  d: Required<GuardDeps>,
  turnAt: Map<string, number>,
  seenSince: number,
) {
  const now = d.now();
  const g = G.readGuard(d.deskFile);
  const parents = [...new Set(Object.values(g.orphans).map((o) => o?.parent))].filter(
    (p): p is string => typeof p === "string",
  );
  const done: string[] = [];
  for (const parent of parents) {
    const due = G.dueOrphans(g, parent, now);
    if (!due.length) {
      continue;
    }
    const l = d.liveness.at(now)(parent);
    const ran = due.filter((o) =>
      G.parentRanSince({
        turnAt: turnAt.get(parent),
        lastAt: l.lastAt,
        endedAt: o.endedAt,
        seenSince,
      }),
    );
    if (ran.length) {
      G.changeGuard(d.deskFile, (x) => ran.forEach((o) => delete x.orphans[o.k]), now);
    }
    const left = due.filter((o) => !ran.includes(o));
    if (!left.length || l.busy === true || l.job) {
      continue;
    }
    let role: Role = null;
    try {
      role = roleOf(parent, d.deskFile);
    } catch {}
    if (!G.sendingOn(d.deskFile)) {
      G.changeGuard(d.deskFile, (x) => left.forEach((o) => (x.orphans[o.k].wokenAt = now)), now);
      d.log.info?.(`[stuck-guard] send off: not waking ${parent} children=${left.length}`);
      continue;
    }
    await d.callGateway({
      method: "sessions.send",
      params: {
        key: parent,
        message: G.orphanWakeMessage(left),
        idempotencyKey: `stuck-orphan-${parent}-${now}`,
        ...(role ? { fromSessionKey: role.area.rootKey } : {}),
      },
      timeoutMs: 60_000,
    });
    G.changeGuard(d.deskFile, (x) => left.forEach((o) => (x.orphans[o.k].wokenAt = now)), now);
    if (role?.kind === "ticket") {
      G.addNote(
        d.deskFile,
        role.area.rootKey,
        `woke ${parent}: its sub-agent result never reached it (${left.map((o) => o.child).join(", ")}).`,
        now,
      );
    }
    d.log.info?.(`[stuck-guard] orphan wake ${parent} children=${left.length}`);
    done.push(parent);
  }
  return done;
}

/** Runs fn at each of CHECKS_MS until it answers anything but "busy". */
function retryWhileBusy(
  d: Required<GuardDeps>,
  what: string,
  fn: () => Promise<string>,
  i = 0,
): void {
  d.schedule(
    () => {
      fn()
        .then((r) => {
          if (r === "busy" && i + 1 < CHECKS_MS.length) {
            retryWhileBusy(d, what, fn, i + 1);
          }
        })
        .catch((e) => d.log.warn?.(`[stuck-guard] ${what} failed: ${e?.message ?? e}`));
    },
    CHECKS_MS[i] - (i ? CHECKS_MS[i - 1] : 0),
  );
}

export function registerStuckGuard(api: OpenClawPluginApi, deps: GuardDeps) {
  const d: Required<GuardDeps> = {
    deskFile: defaultDesk(),
    wakeDir: defaultWakeDir(),
    seatRoom: defaultSeatRoom,
    now: Date.now,
    schedule: (fn, ms) => void setTimeout(fn, ms).unref?.(),
    clearArea: () => {},
    ...deps,
  };
  // Cause 6: each chat's last turn start, as this gateway saw it (lost on a restart; liveness lastAt is the fallback).
  const turnAt = new Map<string, number>();
  const seenSince = d.now();
  // Its own unref'd timer, not d.schedule: a test's synchronous schedule would make the loop spin.
  const orphanLoop = (): void =>
    void setTimeout(() => {
      checkOrphans(d, turnAt, seenSince)
        .catch((e) => d.log.warn?.(`[stuck-guard] orphan check failed: ${e?.message ?? e}`))
        .finally(orphanLoop);
    }, ORPHAN_EVERY_MS).unref?.();
  orphanLoop();

  // oxlint-disable-next-line typescript-eslint/no-explicit-any
  api.on("subagent_ended", (event: any, ctx: any) => {
    const parent: string = ctx?.requesterSessionKey ?? "";
    const child: string = ctx?.childSessionKey ?? event?.targetSessionKey ?? "";
    if (!child || !G.orphanParentOk(parent)) {
      return;
    }
    const now = d.now();
    const endedAt = typeof event?.endedAt === "number" ? event.endedAt : now;
    try {
      G.changeGuard(
        d.deskFile,
        (g) =>
          void (g.orphans[`${child}|${event?.runId ?? ctx?.runId ?? endedAt}`] = {
            parent,
            child,
            endedAt,
            outcome: typeof event?.outcome === "string" ? event.outcome : "ok",
          }),
        now,
      );
    } catch (e) {
      d.log.warn?.(`[stuck-guard] orphan record failed: ${(e as Error)?.message ?? e}`);
    }
  });

  api.on(
    "before_prompt_build",
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    async (event: any, ctx: any) => {
      const key: string = ctx?.sessionKey ?? "";
      const trigger: string = ctx?.trigger ?? "";
      if (key) {
        turnAt.set(key, d.now());
      }
      if (!key || trigger === "heartbeat" || trigger === "cron" || key.includes(":subagent:")) {
        return {};
      }
      try {
        const areas = readAreas(d.deskFile);
        const area = areas.find((a) => a.rootKey === key);
        if (!area) {
          return {};
        }
        const now = d.now();
        const g = G.stuckGroups(feedOf(d.deskFile, areas, area.id, now, d.liveness.at(now)));
        const notes = G.takeNotes(d.deskFile, key, now);
        const block = G.claimedBlock({
          check: g.check,
          fromTicket: G.wokenByAll(event?.prompt ?? ""),
          notes,
          cli: d.ticketCli,
        });
        if (block) {
          d.log.info?.(
            `[stuck-guard] root ${area.id} claimed=${g.check.length} notes=${notes.length}`,
          );
        }
        return block ? { prependContext: block } : {};
      } catch (e) {
        d.log.warn?.(`[stuck-guard] prompt block failed: ${(e as Error)?.message ?? e}`);
        return {};
      }
    },
    { priority: 25 },
  );

  // oxlint-disable-next-line typescript-eslint/no-explicit-any
  api.on("agent_end", (event: any, ctx: any) => {
    const key: string = ctx?.sessionKey ?? "";
    const trigger: string = ctx?.trigger ?? "";
    if (!key || trigger === "heartbeat" || trigger === "cron") {
      return;
    }
    let role: Role;
    try {
      role = roleOf(key, d.deskFile);
    } catch {
      return;
    }
    if (!role) {
      return;
    }
    if (role.kind === "root") {
      const reply = lastAssistantText(event?.messages);
      const ms = typeof event?.durationMs === "number" ? event.durationMs : 0;
      if (event?.success !== false) {
        void afterRootTurn(key, reply, ms, d).catch((e) =>
          d.log.warn?.(`[stuck-guard] root line failed: ${e?.message ?? e}`),
        );
      }
      return;
    }
    const r = role;
    // The Docket's clearing pass for the ticket's area, after this guard's own checks (CHECKS_MS).
    d.schedule(() => d.clearArea(r.area.id), 40_000);
    if (event?.success === false) {
      const error = String(event?.error ?? "unknown error");
      retryWhileBusy(d, `resume ${key}`, () => afterTicketFailure(key, error, r, d));
    } else {
      retryWhileBusy(d, `nudge ${key}`, () => afterTicketTurn(key, r, d));
    }
  });
}
