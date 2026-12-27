import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { home } = vi.hoisted(() => ({
  home: `${process.env.TMPDIR ?? "/tmp"}/pulse-localstate-home-${process.pid}-${Date.now()}`,
}));
vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, homedir: () => home, default: { ...os, homedir: () => home } };
});

import { localStateValue } from "./localstate.js";

const base = path.join(home, ".openclaw", "workspace", "memory", "online-presence");

beforeAll(() => {
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(
    path.join(base, "state.json"),
    JSON.stringify({
      n: 12,
      zero: 0,
      text: "34",
      none: null,
      no: false,
      yes: true,
      blank: " ",
      list: [5],
    }),
  );
});
afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("localStateValue", () => {
  it("reads a number, also one written as text", async () => {
    expect(await localStateValue("state.json#n")).toBe(12);
    expect(await localStateValue("state.json#zero")).toBe(0);
    expect(await localStateValue("state.json#text")).toBe(34);
  });

  it.each(["none", "no", "yes", "blank", "list"])(
    "does not make a number out of a value that is none (%s)",
    async (key) => {
      await expect(localStateValue(`state.json#${key}`)).rejects.toThrow(/not a number/);
    },
  );

  // 2026-12-22: the job that wrote a file had stopped, and its old number was a new point every six hours.
  it("does not read a file that its job no longer writes; a weekly job may take its week", async () => {
    const file = path.join(base, "job.json");
    const writtenDaysAgo = (days: number) => {
      fs.writeFileSync(file, JSON.stringify({ n: 31 }));
      const at = new Date(Date.now() - days * 86_400_000);
      fs.utimesSync(file, at, at);
      return at.toISOString().slice(0, 10);
    };
    writtenDaysAgo(8);
    expect(await localStateValue("job.json#n")).toBe(31);
    const day = writtenDaysAgo(30);
    await expect(localStateValue("job.json#n")).rejects.toThrow(
      `job.json was last written on ${day}`,
    );
    // A number that is asked for once a month may be a month older.
    const monthly = 30 * 86_400;
    expect(await localStateValue("job.json#n", monthly)).toBe(31);
    writtenDaysAgo(45);
    await expect(localStateValue("job.json#n", monthly)).rejects.toThrow(/was last written on/);
  });
});
