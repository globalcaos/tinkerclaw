// FORK 2026-12-13 (standing jobs): a cron job may not run in a mega-chat root. Invented areas and keys.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { megaChatRootRefusal } from "./megachat-root-guard.js";

let dir = "";
let desk = "";
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "megachat-root-guard-"));
  desk = path.join(dir, "tinker-ui-state.json");
  const book = {
    v: 1,
    on: true,
    areas: [
      { id: "main", name: "Main" },
      { id: "garden", name: "Garden" },
    ],
    roots: { garden: "tinker:root-garden" },
  };
  fs.writeFileSync(desk, JSON.stringify({ choices: { "areas:book": JSON.stringify(book) } }));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("megaChatRootRefusal", () => {
  it("refuses an enabled job aimed at a root, short or long key, and names the standing job", () => {
    for (const sessionTarget of [
      "session:agent:main:tinker:root-garden",
      "session:tinker:root-garden",
    ]) {
      const why = megaChatRootRefusal({ enabled: true, sessionTarget }, desk);
      expect(why).toContain('root chat of the "garden" mega-chat');
      expect(why).toContain("use the area's Auto-remind standing job");
      expect(why).toContain("megachat-reminder.d/garden.md");
    }
  });

  it("refuses a job with no enabled field (cron's default is on) and a `current` target in a root", () => {
    expect(megaChatRootRefusal({ sessionTarget: "session:tinker:root-garden" }, desk)).toBeTruthy();
    expect(
      megaChatRootRefusal(
        { sessionTarget: "current", sessionKey: "agent:main:tinker:root-garden" },
        desk,
      ),
    ).toBeTruthy();
  });

  it("lets a disabled job stand, so a pause always works and a disabled one-shot is exempt", () => {
    expect(
      megaChatRootRefusal({ enabled: false, sessionTarget: "session:tinker:root-garden" }, desk),
    ).toBeUndefined();
  });

  it("lets a job aimed elsewhere stand, and reads no desk file as no roots", () => {
    expect(
      megaChatRootRefusal({ enabled: true, sessionTarget: "session:tinker:a-ticket" }, desk),
    ).toBeUndefined();
    expect(megaChatRootRefusal({ enabled: true, sessionTarget: "isolated" }, desk)).toBeUndefined();
    expect(megaChatRootRefusal({ enabled: true, sessionTarget: "main" }, desk)).toBeUndefined();
    expect(
      megaChatRootRefusal(
        { enabled: true, sessionTarget: "session:tinker:root-garden" },
        path.join(dir, "missing.json"),
      ),
    ).toBeUndefined();
  });
});
