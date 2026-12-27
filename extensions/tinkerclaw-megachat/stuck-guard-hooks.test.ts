// The stuck guard's hooks (FORK 2026-12-14) against a temp desk and board, a fake gateway and fake liveness:
// a silent ticket is woken once, a failed ticket resumed once (hydration: Sonnet pin first), a root that started a
// ticket and answered NO_REPLY gets its line, and a woken root reads the claimed steps. Invented keys only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as G from "./lib/stuck-guard.mjs";
import { addCard, addStep, taskCardsDirFor } from "./lib/task-cards.mjs";
import {
  afterRootTurn,
  afterTicketFailure,
  afterTicketTurn,
  checkOrphans,
  type GuardDeps,
  registerStuckGuard,
  roleOf,
  SONNET_PIN,
} from "./stuck-guard-hooks.js";

const NOW = 1_800_000_000_000;
const ROOT = "agent:main:tinker:rootA";
const TK = "agent:main:tinker:tkA";

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stuck-hooks-"));
  const deskFile = path.join(dir, "tinker-ui-state.json");
  const book = {
    on: true,
    areas: [{ id: "research", name: "Research" }],
    roots: { research: ROOT },
  };
  fs.writeFileSync(deskFile, JSON.stringify({ choices: { "areas:book": JSON.stringify(book) } }));
  const cards = taskCardsDirFor(deskFile);
  const c = addCard(cards, "research", { title: "Build it" }, NOW - 5_000).card;
  addStep(
    cards,
    "research",
    c.id,
    { label: "build", ask: "build it", ticket: { key: TK, title: "Ticket A" } },
    NOW - 4_000,
  );
  addStep(
    cards,
    "research",
    c.id,
    { label: "prove", ask: "prove it", state: "claimed", ticket: { key: TK, title: "Ticket A" } },
    NOW - 3_000,
  );
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  let busy = false;
  let pin = "";
  const deps: Required<GuardDeps> = {
    log: {},
    callGateway: async (req) => {
      sent.push(req);
      return {};
    },
    liveness: { at: () => () => ({ busy, lastAt: NOW - 1000, job: false, pin }) },
    ticketCli: "/x/openclaw-ticket.mjs",
    deskFile,
    wakeDir: path.join(dir, "ticket-wakes"),
    seatRoom: async () => true,
    now: () => NOW,
    schedule: (fn) => fn(),
  };
  return {
    dir,
    deskFile,
    cardId: c.id,
    sent,
    deps,
    setBusy: (b: boolean) => (busy = b),
    setPin: (p: string) => (pin = p),
  };
}

describe("roleOf", () => {
  it("a root, a ticket named on a card, and a stranger", () => {
    const s = setup();
    expect(roleOf(ROOT, s.deskFile)?.kind).toBe("root");
    expect(roleOf(TK, s.deskFile)).toMatchObject({
      kind: "ticket",
      area: { id: "research", rootKey: ROOT },
    });
    expect(roleOf("agent:main:tinker:nobody", s.deskFile)).toBeNull();
    expect(roleOf("agent:main:subagent:x", s.deskFile)).toBeNull();
  });
});

describe("afterTicketTurn (cause 2)", () => {
  it("wakes the idle ticket once from its root, tells the butler, then only notes a second silent end", async () => {
    const s = setup();
    const role = roleOf(TK, s.deskFile)!;
    expect(await afterTicketTurn(TK, role, s.deps)).toBe("nudged");
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0].method).toBe("sessions.send");
    expect(s.sent[0].params).toMatchObject({ key: TK, fromSessionKey: ROOT });
    expect(String(s.sent[0].params.message)).toContain(`${s.cardId} · s1 · build`);
    expect(await afterTicketTurn(TK, role, s.deps)).toBe("already-nudged");
    expect(s.sent).toHaveLength(1);
    const notes = G.takeNotes(s.deskFile, ROOT, NOW);
    expect(notes.map((n) => n.text).join("\n")).toMatch(/woke .*tkA once[\s\S]*ended again/);
  });
  it("a busy ticket is left alone", async () => {
    const s = setup();
    s.setBusy(true);
    expect(await afterTicketTurn(TK, roleOf(TK, s.deskFile)!, s.deps)).toBe("busy");
    expect(s.sent).toHaveLength(0);
  });
});

describe("afterTicketFailure (cause 3)", () => {
  const HYD = "reasoning hydration failed: Encrypted content could not be decrypted or parsed.";
  it("hydration: pins Sonnet, resends once, and the second failure only tells the butler", async () => {
    const s = setup();
    const role = roleOf(TK, s.deskFile)!;
    expect(await afterTicketFailure(TK, HYD, role, s.deps)).toBe("pin-and-resend");
    expect(s.sent.map((r) => r.method)).toEqual(["sessions.patch", "sessions.send"]);
    expect(s.sent[0].params).toEqual({ key: TK, model: SONNET_PIN });
    expect(await afterTicketFailure(TK, HYD, role, s.deps)).toBe("tell");
    expect(s.sent).toHaveLength(2);
    expect(G.takeNotes(s.deskFile, ROOT, NOW).at(-1)?.text).toMatch(
      /Not resumed: already resumed once/,
    );
  });
  it("an owner stop is never resent", async () => {
    const s = setup();
    expect(await afterTicketFailure(TK, "aborted", roleOf(TK, s.deskFile)!, s.deps)).toBe("tell");
    expect(s.sent).toHaveLength(0);
  });
});

describe("afterRootTurn (addendum 06:59)", () => {
  it("a NO_REPLY after arming a ticket wake posts the started line; a spoken reply posts nothing", async () => {
    const s = setup();
    fs.mkdirSync(s.deps.wakeDir, { recursive: true });
    fs.writeFileSync(
      path.join(s.deps.wakeDir, "ticket-wake-tkA.json"),
      JSON.stringify({
        unit: "ticket-wake-tkA",
        rootKey: ROOT,
        ticketKey: TK,
        armedAt: NOW - 20_000,
        argv: [
          "--label",
          "Ticket A",
          "--message",
          `turn finished, continue\n⟦FROM⟧ ${TK}\n⟦TASK⟧ sweep it`,
        ],
      }),
    );
    expect(await afterRootTurn(ROOT, "All started, ticket A.", 60_000, s.deps)).toBe("spoke");
    expect(await afterRootTurn(ROOT, "NO_REPLY", 60_000, s.deps)).toBe("posted");
    expect(s.sent[0]).toMatchObject({
      method: "chat.inject",
      params: {
        sessionKey: ROOT,
        message: "🤖 Started in ticket Ticket A: sweep it. I report here when it ends.",
      },
    });
    expect(await afterRootTurn(ROOT, "NO_REPLY", 5_000, s.deps)).toBe("no-ticket-started");
  });
});

describe("registerStuckGuard", () => {
  it("a root woken by its ticket reads that ticket's claimed step; the ticket gets no block", async () => {
    const s = setup();
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    const handlers: Record<string, any> = {};
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    const api: any = { on: (name: string, fn: unknown) => (handlers[name] = fn) };
    registerStuckGuard(api, s.deps);
    const out = await handlers.before_prompt_build(
      { prompt: `turn finished, continue\n⟦FROM⟧ ${TK}`, messages: [] },
      { sessionKey: ROOT, trigger: "user" },
    );
    expect(out.prependContext).toContain("Claimed steps waiting for YOUR check");
    expect(out.prependContext).toContain(`${s.cardId} · s2 · check`);
    expect(
      await handlers.before_prompt_build({ prompt: "", messages: [] }, { sessionKey: TK }),
    ).toEqual({});
  });
});

describe("checkOrphans (cause 6: a child's result never reached its parent)", () => {
  const CHILD = "agent:main:subagent:childA";
  const keep = (deskFile: string, endedAt: number, parent = TK) =>
    G.changeGuard(
      deskFile,
      (g) => void (g.orphans[`${CHILD}|run1`] = { parent, child: CHILD, endedAt, outcome: "ok" }),
      NOW,
    );

  it("wakes a quiet parent once, past the grace, and tells its butler", async () => {
    const s = setup();
    keep(s.deskFile, NOW - G.ORPHAN_GRACE_MS - 1);
    expect(await checkOrphans(s.deps, new Map(), 0)).toEqual([TK]);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0].params.key).toBe(TK);
    expect(s.sent[0].params.fromSessionKey).toBe(ROOT);
    expect(String(s.sent[0].params.message)).toContain(CHILD);
    expect(G.takeNotes(s.deskFile, ROOT, NOW)[0].text).toContain(CHILD);
    expect(await checkOrphans(s.deps, new Map(), 0)).toEqual([]);
    expect(s.sent).toHaveLength(1);
  });

  it("a parent that ran since the end is left alone and the end is forgotten", async () => {
    const s = setup();
    const ended = NOW - G.ORPHAN_GRACE_MS - 1;
    keep(s.deskFile, ended);
    expect(await checkOrphans(s.deps, new Map([[TK, ended + 5]]), 0)).toEqual([]);
    expect(s.sent).toHaveLength(0);
    expect(G.readGuard(s.deskFile).orphans).toEqual({});
  });

  it("a busy parent and an end inside the grace wait for the next look", async () => {
    const s = setup();
    keep(s.deskFile, NOW - G.ORPHAN_GRACE_MS - 1);
    s.setBusy(true);
    expect(await checkOrphans(s.deps, new Map(), 0)).toEqual([]);
    s.setBusy(false);
    G.changeGuard(s.deskFile, (g) => (g.orphans[`${CHILD}|run1`].endedAt = NOW - 1000), NOW);
    expect(await checkOrphans(s.deps, new Map(), 0)).toEqual([]);
    expect(s.sent).toHaveLength(0);
    expect(Object.keys(G.readGuard(s.deskFile).orphans)).toHaveLength(1);
  });

  it("subagent_ended keeps the end of a Tinker chat's child only", () => {
    const s = setup();
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    const handlers: Record<string, any> = {};
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    const api: any = { on: (name: string, fn: unknown) => (handlers[name] = fn) };
    registerStuckGuard(api, s.deps);
    handlers.subagent_ended(
      { targetSessionKey: CHILD, runId: "r1", endedAt: NOW - 5, outcome: "ok" },
      { requesterSessionKey: TK, childSessionKey: CHILD },
    );
    handlers.subagent_ended(
      { targetSessionKey: "agent:main:subagent:x", runId: "r2" },
      {
        requesterSessionKey: "agent:main:subagent:parent",
        childSessionKey: "agent:main:subagent:x",
      },
    );
    expect(Object.values(G.readGuard(s.deskFile).orphans)).toEqual([
      { parent: TK, child: CHILD, endedAt: NOW - 5, outcome: "ok" },
    ]);
  });
});

describe("the owner's off switch (stuck-guard-switch.json send:false, 2026-12-16)", () => {
  it("no nudge, no resend, no orphan wake is sent; the butler still gets the notes", async () => {
    const s = setup();
    fs.writeFileSync(G.switchFile(s.deskFile), JSON.stringify({ send: false }));
    expect(G.sendingOn(s.deskFile)).toBe(false);
    expect(await afterTicketTurn(TK, roleOf(TK, s.deskFile)!, s.deps)).toBe("send-off");
    expect(
      await afterTicketFailure(TK, "Error: 529 overloaded", roleOf(TK, s.deskFile)!, s.deps),
    ).toBe("tell");
    G.changeGuard(
      s.deskFile,
      (g) =>
        void (g.orphans["agent:main:subagent:c|r"] = {
          parent: TK,
          child: "agent:main:subagent:c",
          endedAt: NOW - G.ORPHAN_GRACE_MS - 1,
        }),
      NOW,
    );
    expect(await checkOrphans(s.deps, new Map(), 0)).toEqual([]);
    expect(s.sent).toHaveLength(0);
    expect(G.takeNotes(s.deskFile, ROOT, NOW).length).toBeGreaterThanOrEqual(2);
  });
});
