/**
 * The calendar sync as cron runs it: a child process with `gog` answered by a stand-in on PATH and
 * the store in a home folder of its own.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTROL_PANEL_SCHEMA_SQL } from "../src/store/schema.js";

const SCRIPT = fileURLToPath(new URL("./sync-calendar.mjs", import.meta.url));
let home: string;
let dbPath: string;

/** The store in this folder, as the gateway makes it. */
function newStore(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "store.db");
  const db = new Database(file);
  db.exec(CONTROL_PANEL_SCHEMA_SQL);
  db.close();
  return file;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cp-sync-"));
  dbPath = newStore(path.join(home, ".openclaw", "data", "control-panel"));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function sync(events: unknown[]) {
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(home, "events.json"), JSON.stringify({ events }));
  fs.writeFileSync(path.join(bin, "gog"), `#!/bin/sh\ncat "$HOME/events.json"\n`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [SCRIPT, "2026-05-11", "2026-05-25"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
  });
  const db = new Database(dbPath, { readonly: true });
  const ids = db.prepare("SELECT event_id FROM calendar_event_cache ORDER BY event_id").all();
  db.close();
  return { ...run, ids: ids.map((r) => (r as { event_id: string }).event_id) };
}

const timed = (over: Record<string, unknown>) => ({
  summary: "Dentist",
  start: { dateTime: "2026-05-12T10:00:00Z" },
  end: { dateTime: "2026-05-12T11:00:00Z" },
  ...over,
});

describe("sync-calendar.mjs", () => {
  it("stores the other events when one has no id, and counts it as skipped", () => {
    const run = sync([
      timed({ id: "e1" }),
      timed({}),
      timed({ id: "", iCalUID: "e2@example.com" }),
      timed({ id: "e3", start: { date: "2026-05-13" }, end: { date: "2026-05-14" } }),
    ]);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.ids).toEqual(["e1", "e2@example.com", "e3"]);
    expect(run.stdout).toContain("upserted 3 events (2 timed, 1 all-day), skipped 1");
  });

  it("writes to the store of the gateway when the settings put it in another folder", () => {
    dbPath = newStore(path.join(home, "work-panel"));
    const settings = path.join(home, ".openclaw", "openclaw.json");
    fs.writeFileSync(
      settings,
      `{
        // the gateway reads JSON5
        plugins: { entries: { "tinkerclaw-task-panel": { config: { dataDir: "~/work-panel" } } } },
      }`,
    );
    const run = sync([timed({ id: "e1" })]);
    expect(run.stderr).toBe("");
    expect(run.ids).toEqual(["e1"]);

    // Nobody knows where the store is: no other one gets the events.
    fs.writeFileSync(settings, "{ plugins: {");
    const lost = sync([timed({ id: "e2" })]);
    expect(lost.status).not.toBe(0);
    expect(lost.stderr).toContain("JSON5");
    expect(lost.ids).toEqual(["e1"]);
  });
});
