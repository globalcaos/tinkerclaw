import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LanePriority } from "../../process/lane-priority.js";
import { resetRunPriorityCacheForTest, resolveRunPriority } from "./run-priority.js";

const BOOK = {
  v: 1,
  on: true,
  areas: [{ id: "main" }, { id: "tinkerclaw" }, { id: "family" }],
  roots: { tinkerclaw: "agent:main:tinker:root1", family: "agent:main:tinker:root2" },
  tabs: { "tab-t1": "tinkerclaw" },
  chats: { "agent:main:tinker:ticket2": "family" },
};
const TABS = [
  { id: "tab-t1", sessionKey: "agent:main:tinker:ticket1", title: "a ticket", isAttached: true },
  { id: "tab-x", sessionKey: "agent:main:tinker:loose", title: "a loose chat", isAttached: true },
];

function writeDesk(file: string, book: unknown, tabs: unknown[] = TABS): void {
  fs.writeFileSync(file, JSON.stringify({ tabs, choices: { "areas:book": JSON.stringify(book) } }));
}

describe("resolveRunPriority", () => {
  let dir: string;
  let desk: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-priority-"));
    desk = path.join(dir, "tinker-ui-state.json");
    writeDesk(desk, BOOK);
    resetRunPriorityCacheForTest();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    resetRunPriorityCacheForTest();
  });

  it("puts the home chat and each area's root chat first", () => {
    expect(resolveRunPriority("agent:main:main", desk)).toBe(LanePriority.Owner);
    expect(resolveRunPriority("agent:main:tinker:root1", desk)).toBe(LanePriority.Owner);
    expect(resolveRunPriority("agent:main:tinker:root2", desk)).toBe(LanePriority.Owner);
  });

  it("puts tickets (filed by tab or by chat) and subagents in the background", () => {
    expect(resolveRunPriority("agent:main:tinker:ticket1", desk)).toBe(LanePriority.Background);
    expect(resolveRunPriority("agent:main:tinker:ticket2", desk)).toBe(LanePriority.Background);
    expect(resolveRunPriority("agent:main:subagent:abc", desk)).toBe(LanePriority.Background);
  });

  // FORK 2026-12-22: bug-log aged-ticket-beats-owner-prompt, step 2.
  it("keeps a prompt the owner typed or tapped in a mega-chat at Owner", () => {
    expect(
      resolveRunPriority("agent:main:tinker:root1", desk, "22c3b982-3cb3-40ad-815b-b014f4d41ea2"),
    ).toBe(LanePriority.Owner);
    expect(
      resolveRunPriority("agent:main:main", desk, "4a7dbbe5-7f16-4c47-b3f0-2f37804beda2"),
    ).toBe(LanePriority.Owner);
  });

  it("ranks an agent's wake into a mega-chat as Normal", () => {
    for (const runId of [
      "wake-agent:main:tinker:ticket1-1797893600211",
      "reminder-tinkerclaw-1797926608308",
      "longjob-1797930750688-rr3hgv",
      "bg-turn-bgt-mxxvq101-2fgi72",
    ]) {
      expect(resolveRunPriority("agent:main:tinker:root1", desk, runId)).toBe(LanePriority.Normal);
    }
    expect(
      resolveRunPriority("agent:main:tinker:ticket1", desk, "wake-agent:main:tinker:x-1"),
    ).toBe(LanePriority.Background);
  });

  it("puts reflection and temp runs last", () => {
    expect(resolveRunPriority("agent:main:fractal:abc", desk)).toBe(LanePriority.Side);
    expect(resolveRunPriority("temp:jev-explain:jev-explain-1", desk)).toBe(LanePriority.Side);
  });

  it("leaves any other chat at Normal, and a run with no key too", () => {
    expect(resolveRunPriority("agent:main:tinker:loose", desk)).toBe(LanePriority.Normal);
    expect(resolveRunPriority(undefined, desk)).toBe(LanePriority.Normal);
    expect(resolveRunPriority("  ", desk)).toBe(LanePriority.Normal);
  });

  it("falls back to Normal without a desk file, the home chat still first", () => {
    const missing = path.join(dir, "nope.json");
    expect(resolveRunPriority("agent:main:tinker:root1", missing)).toBe(LanePriority.Normal);
    expect(resolveRunPriority("agent:main:main", missing)).toBe(LanePriority.Owner);
  });

  it("never throws: a desk path that cannot be read as a file gives Normal", () => {
    // A folder passes statSync and then fails any read: the run keeps going, only its place in the queue is plain.
    expect(resolveRunPriority("agent:main:tinker:root1", dir)).toBe(LanePriority.Normal);
    fs.writeFileSync(desk, "{ not json");
    expect(() => resolveRunPriority("agent:main:tinker:root1", desk)).not.toThrow();
  });

  it("reads the desk file again when it changes", () => {
    expect(resolveRunPriority("agent:main:tinker:loose", desk)).toBe(LanePriority.Normal);
    writeDesk(desk, { ...BOOK, roots: { ...BOOK.roots, family: "agent:main:tinker:loose" } });
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(desk, later, later);
    expect(resolveRunPriority("agent:main:tinker:loose", desk)).toBe(LanePriority.Owner);
  });
});
