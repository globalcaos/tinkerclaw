// 2026-12-06 (need: opening a butler ticket reads none of its waiting lines aloud). app.ts is a browser entry with no
// export, so its part is checked here: the voice queue's options pass `quietOpen` to both players, and the rule that
// names a butler ticket is lifted from its source and run against a real area book.
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  type AreaBook,
  areaOfSession,
  areaOfTab,
  areaRootKey,
  emptyAreaBook,
  rootAreaOf,
} from "./areas.js";

const APP = readFileSync(path.join(__dirname, "app.ts"), "utf8");

/** Functions of app.ts, lifted from its source and run with stand-ins for what they reach for. */
function lift<T>(names: string[], scope: Record<string, unknown>): T {
  const source = names.map((name) => {
    const start = APP.indexOf(`\nfunction ${name}(`);
    expect(start, `${name} moved or was renamed`).toBeGreaterThan(0);
    return APP.slice(start, APP.indexOf("\n}\n", start) + 3);
  });
  const js = ts.transpile(source.join("\n"), { target: ts.ScriptTarget.ES2022 });
  return new Function(...Object.keys(scope), `${js}\nreturn { ${names.join(", ")} };`)(
    ...Object.values(scope),
  ) as T;
}

describe("app.ts voice queue wiring", () => {
  it("the queue's options pass quietOpen = isButlerTicketChat, and both players take them as they are", () => {
    const at = APP.indexOf("const voiceQueue = {");
    expect(at, "voiceQueue moved or was renamed").toBeGreaterThan(0);
    const options = APP.slice(at, APP.indexOf("\n  };\n", at));
    expect(options).toMatch(/^\s*quietOpen: \(key: string\) => isButlerTicketChat\(key\),$/m);
    const calls = APP.split("startVoicePolling({").slice(1);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const body = call.slice(0, call.indexOf("\n    });"));
      expect(body).toMatch(/^\s*\.\.\.voiceQueue,/);
      expect(body).not.toContain("quietOpen");
    }
  });
});

describe("isButlerTicketChat (app.ts)", () => {
  const ROOT = "agent:main:tinker:mega";
  const HOME = "agent:main:main";
  /** Main, an area with a root (its mega-chat) and an area with none; the switch on. */
  const bookOn = (): AreaBook => ({
    ...emptyAreaBook(),
    at: 1,
    on: true,
    areas: [
      { id: "main", name: "Main", icon: "🏠" },
      { id: "area-one", name: "Area one", icon: "📁" },
      { id: "area-two", name: "Area two", icon: "📁" },
    ],
    roots: { "area-one": ROOT },
    chats: {
      [ROOT]: "area-one",
      "agent:main:tinker:ticket-a": "area-one",
      "agent:main:tinker:ticket-b": "area-two",
    },
    // ticket-c is filed by its open tab only
    tabs: { "tab-c": "area-one" },
  });
  const tabs = [
    { id: "tab-main", sessionKey: HOME },
    { id: "tab-c", sessionKey: "agent:main:tinker:ticket-c" },
  ];
  function rule(book: AreaBook) {
    const fns: { sessionKeyMatches: (a: string, b: string) => boolean } & Record<
      string,
      (...a: unknown[]) => unknown
    > = lift(["sessionKeyMatches", "isRootKey", "isButlerTicketChat"], {
      sessionKey: "",
      tabs,
      areaBookNow: () => book,
      keysMatch: (a: string, b: string) => fns.sessionKeyMatches(a, b),
      rootAreaOf,
      areaOfTab,
      areaOfSession,
      areaRootKey,
    });
    return (key: string) => fns.isButlerTicketChat(key) as boolean;
  }

  it("a chat of an area with a root, other than the root, is a ticket (by its session or by its open tab)", () => {
    const isTicket = rule(bookOn());
    expect(isTicket("tinker:ticket-a")).toBe(true);
    expect(isTicket("agent:main:tinker:ticket-a")).toBe(true);
    expect(isTicket("tinker:ticket-c")).toBe(true);
  });

  it("the root itself, the home chat, Main's chats and the chats of an area with no root are not", () => {
    const isTicket = rule(bookOn());
    expect(isTicket("tinker:mega")).toBe(false);
    expect(isTicket(HOME)).toBe(false);
    expect(isTicket("tinker:ticket-main")).toBe(false);
    expect(isTicket("tinker:ticket-b")).toBe(false);
  });

  it("with the area switch off nothing is a ticket", () => {
    const isTicket = rule({ ...bookOn(), on: false });
    expect(isTicket("tinker:ticket-a")).toBe(false);
    expect(isTicket("tinker:ticket-c")).toBe(false);
  });
});
