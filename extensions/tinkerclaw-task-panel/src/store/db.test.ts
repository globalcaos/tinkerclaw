import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addAxisParentIdColumn,
  addTaskOperatorIdColumn,
  closeDb,
  getDb,
  migrateRemoveAxisCheck,
  stripTodoistMetadata,
} from "./db.js";
import { CONTROL_PANEL_SCHEMA_SQL } from "./schema.js";
import { addTask } from "./tasks.js";
import { setupInMemoryConfig } from "./test-helpers.js";

describe("a store that could not be opened the first time", () => {
  // Another process held the new file, or the file was damaged. getDb had kept the connection before the tables were
  // made, so every later call met a store without tables until the gateway restarted (2026-12-22).
  it("is built by the next call, when the reason is gone", () => {
    const { cleanup, ...cfg } = setupInMemoryConfig();
    closeDb();
    for (const file of fs.readdirSync(cfg.dataDir)) {
      fs.rmSync(path.join(cfg.dataDir, file));
    }
    fs.writeFileSync(cfg.dbPath, "this is no database file".repeat(50));
    expect(() => getDb(cfg)).toThrow(/not a database/);
    fs.rmSync(cfg.dbPath);
    const tables = getDb(cfg).prepare("SELECT name FROM sqlite_master WHERE name = 'task'").all();
    expect(tables).toHaveLength(1);
    cleanup();
  });
});

describe("addAxisParentIdColumn migration", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`
      CREATE TABLE task_axis (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 100,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO task_axis (id, label, position, created_at, updated_at)
        VALUES ('online', 'Online', 100, 0, 0), ('acme', 'Acme', 200, 0, 0);
    `);
  });

  afterEach(() => db.close());

  it("adds parent_id column without losing existing rows", () => {
    addAxisParentIdColumn(db);
    const cols = db.prepare("PRAGMA table_info(task_axis)").all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("parent_id");
    const rows = db.prepare("SELECT id, parent_id FROM task_axis ORDER BY id").all() as Array<{
      id: string;
      parent_id: string | null;
    }>;
    expect(rows).toEqual([
      { id: "acme", parent_id: null },
      { id: "online", parent_id: null },
    ]);
  });

  it("is idempotent — running twice does not throw", () => {
    addAxisParentIdColumn(db);
    expect(() => addAxisParentIdColumn(db)).not.toThrow();
  });
});

/**
 * FORK 2026-05-22: regression for the v3.5 boot-ordering crash. Catches the
 * class where schema.ts/schema.sql references a column that only exists
 * after a later migration. The original symptom was
 * `SqliteError: no such column: parent_id` thrown from schema.exec() at
 * boot, which silently broke the plugin loader (re-registrations after
 * `http server listening` never made it into the RPC routing table).
 *
 * Test path: seed a tmpdir with a v3.3-shaped task_axis (no parent_id),
 * then call getDb() — which runs schema.exec() + migrations in their real
 * boot order. Must not throw, must end with parent_id present + existing
 * rows preserved.
 */
describe("getDb() boot path on a pre-v3.5 DB", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-boot-test-"));
    dbPath = path.join(dir, "store.db");
    // Seed the file with a v3.3-shaped task_axis (parent_id missing).
    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE task_axis (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 100,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO task_axis (id, label, position, created_at, updated_at)
        VALUES ('legacy-axis-1', 'Legacy 1', 100, 0, 0),
               ('legacy-axis-2', 'Legacy 2', 200, 0, 0);
    `);
    seed.close();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not throw + adds parent_id + preserves existing rows", () => {
    const cfg = {
      dbPath,
      dataDir: dir,
      calendarSync: false,
      briefingImport: false,
      execMode: false,
    } as Parameters<typeof getDb>[0];
    expect(() => getDb(cfg)).not.toThrow();
    const db = getDb(cfg);
    const cols = db.prepare("PRAGMA table_info(task_axis)").all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("parent_id");
    const legacy = db
      .prepare("SELECT id, parent_id FROM task_axis WHERE id LIKE 'legacy-axis-%' ORDER BY id")
      .all() as Array<{ id: string; parent_id: string | null }>;
    expect(legacy).toEqual([
      { id: "legacy-axis-1", parent_id: null },
      { id: "legacy-axis-2", parent_id: null },
    ]);
  });

  it("creates the task_axis_parent index via the migration (not the schema)", () => {
    const cfg = {
      dbPath,
      dataDir: dir,
      calendarSync: false,
      briefingImport: false,
      execMode: false,
    } as Parameters<typeof getDb>[0];
    const db = getDb(cfg);
    const indexes = db.prepare("PRAGMA index_list(task_axis)").all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toContain("task_axis_parent");
  });
});

/**
 * FORK 2026-05-22: Todoist deprecation cleanup. `stripTodoistMetadata`
 * walks task.metadata_json and removes every `todoist_*` key. If the strip
 * empties the JSON object, the column is set to NULL. Idempotent.
 */
describe("stripTodoistMetadata migration", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`
      CREATE TABLE task (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        metadata_json TEXT
      );
    `);
    db.prepare("INSERT INTO task (id, text, metadata_json) VALUES (?, ?, ?)").run(
      "t1",
      "with todoist",
      JSON.stringify({ todoist_id: "abc123", gmail_thread_ids: ["g1"], note: "keep me" }),
    );
    db.prepare("INSERT INTO task (id, text, metadata_json) VALUES (?, ?, ?)").run(
      "t2",
      "no metadata",
      null,
    );
    db.prepare("INSERT INTO task (id, text, metadata_json) VALUES (?, ?, ?)").run(
      "t3",
      "all todoist",
      JSON.stringify({ todoist_url: "https://...", todoist_labels: ["x"] }),
    );
  });

  afterEach(() => db.close());

  it("strips todoist_* keys from metadata_json while preserving siblings", () => {
    stripTodoistMetadata(db);
    const row = db.prepare("SELECT metadata_json FROM task WHERE id = 't1'").get() as {
      metadata_json: string;
    };
    const t1 = JSON.parse(row.metadata_json) as Record<string, unknown>;
    expect(t1).toEqual({ gmail_thread_ids: ["g1"], note: "keep me" });
  });

  it("sets metadata_json to NULL when nothing remains after strip", () => {
    stripTodoistMetadata(db);
    const t3 = db.prepare("SELECT metadata_json FROM task WHERE id = 't3'").get() as {
      metadata_json: string | null;
    };
    expect(t3.metadata_json).toBeNull();
  });

  it("leaves rows with null metadata_json alone", () => {
    stripTodoistMetadata(db);
    const t2 = db.prepare("SELECT metadata_json FROM task WHERE id = 't2'").get() as {
      metadata_json: string | null;
    };
    expect(t2.metadata_json).toBeNull();
  });

  it("is idempotent — running twice produces the same result", () => {
    stripTodoistMetadata(db);
    const before = db.prepare("SELECT id, metadata_json FROM task ORDER BY id").all();
    stripTodoistMetadata(db);
    const after = db.prepare("SELECT id, metadata_json FROM task ORDER BY id").all();
    expect(after).toEqual(before);
  });
});

describe("addTaskOperatorIdColumn", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`CREATE TABLE task (id TEXT PRIMARY KEY, text TEXT NOT NULL, hands TEXT);`);
    db.prepare("INSERT INTO task (id, text, hands) VALUES (?, ?, ?)").run(
      "t1",
      "ask a colleague later",
      "user",
    );
  });
  afterEach(() => db.close());
  it("adds operator_id without losing rows", () => {
    addTaskOperatorIdColumn(db);
    const cols = db.prepare("PRAGMA table_info(task)").all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("operator_id");
    const row = db.prepare("SELECT id, operator_id FROM task WHERE id = 't1'").get() as {
      id: string;
      operator_id: string | null;
    };
    expect(row).toEqual({ id: "t1", operator_id: null });
  });
  it("is idempotent", () => {
    addTaskOperatorIdColumn(db);
    addTaskOperatorIdColumn(db);
    const cols = db.prepare("PRAGMA table_info(task)").all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === "operator_id")).toHaveLength(1);
  });
});

/**
 * v3.1.1 — the old schema enumerated the allowed axis ids in a CHECK on
 * task.priority_axis. The migration detects any such enumeration (whatever ids
 * it lists) and rebuilds the table without it, keeping rows verbatim.
 */
describe("migrateRemoveAxisCheck on an old-schema DB", () => {
  let dir: string;
  let dbPath: string;
  const cfgFor = () =>
    ({
      dbPath,
      dataDir: dir,
      calendarSync: false,
      briefingImport: false,
      execMode: false,
    }) as unknown as Parameters<typeof getDb>[0];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-axis-check-"));
    dbPath = path.join(dir, "store.db");
    const seed = new Database(dbPath);
    // v3.1-shaped store: enumerated axis CHECK, a custom axis row and a task
    // that sits on it.
    seed.exec(`
      CREATE TABLE briefing_pass (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        pass_number INTEGER NOT NULL,
        delivered_to_user_at INTEGER,
        initial_task_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE task (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        context_md TEXT,
        status TEXT NOT NULL CHECK (status IN ('open','in_progress','resolved','dropped','dismissed')),
        source TEXT NOT NULL,
        source_ref TEXT,
        briefing_pass_id TEXT REFERENCES briefing_pass(id),
        priority_axis TEXT CHECK (priority_axis IN ('online','family','me','acme','meta')),
        priority_rank INTEGER NOT NULL DEFAULT 50,
        carry_days INTEGER NOT NULL DEFAULT 0,
        age_seconds INTEGER NOT NULL DEFAULT 0,
        due_date TEXT,
        dismissal_kind TEXT CHECK (dismissal_kind IN ('not_a_task','not_relevant','wrong_priority','duplicate','out_of_scope','other')),
        dismissal_note TEXT,
        est_minutes INTEGER,
        hands TEXT CHECK (hands IN ('user','assistant','either')),
        inferred_signal_json TEXT,
        metadata_json TEXT,
        recurrence_rule_text TEXT,
        recurrence_parent_id TEXT REFERENCES task(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE TABLE task_axis (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 100,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO task_axis (id, label, position, created_at, updated_at)
        VALUES ('acme', 'Acme Corp', 50, 1, 2);
      INSERT INTO task (id, text, status, source, priority_axis, priority_rank, metadata_json, created_at, updated_at)
        VALUES ('t-acme', 'custom-axis task', 'open', 'manual', 'acme', 3, '{"k":"v"}', 10, 20);
    `);
    seed.close();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("drops the enumerated CHECK and keeps the custom axis row + its tasks verbatim", () => {
    const db = getDb(cfgFor());
    const sql = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='task'").get() as {
        sql: string;
      }
    ).sql;
    expect(sql).not.toContain("priority_axis IN (");

    const axes = db.prepare("SELECT id, label, position FROM task_axis").all();
    // The custom row survives and the non-empty table is not re-seeded.
    expect(axes).toEqual([{ id: "acme", label: "Acme Corp", position: 50 }]);

    const task = db
      .prepare(
        "SELECT id, text, status, priority_axis, priority_rank, metadata_json, created_at, updated_at FROM task WHERE id = 't-acme'",
      )
      .get();
    expect(task).toEqual({
      id: "t-acme",
      text: "custom-axis task",
      status: "open",
      priority_axis: "acme",
      priority_rank: 3,
      metadata_json: '{"k":"v"}',
      created_at: 10,
      updated_at: 20,
    });

    // Any axis id is now accepted — the column is no longer enumerated.
    db.prepare(
      "INSERT INTO task (id, text, status, source, priority_axis, created_at, updated_at) VALUES ('t-new', 'x', 'open', 'manual', 'brand-new-axis', 0, 0)",
    ).run();
    expect(
      (
        db.prepare("SELECT priority_axis FROM task WHERE id = 't-new'").get() as {
          priority_axis: string;
        }
      ).priority_axis,
    ).toBe("brand-new-axis");
  });

  it("is a no-op on an already-migrated table", () => {
    const db = getDb(cfgFor());
    const before = db.prepare("SELECT sql FROM sqlite_master WHERE name='task'").get();
    migrateRemoveAxisCheck(db);
    const after = db.prepare("SELECT sql FROM sqlite_master WHERE name='task'").get();
    expect(after).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM task").get()).toEqual({ n: 1 });
  });
});

/**
 * v3.3: the status CHECK gained 'back_burner'. The table is rebuilt for it, and other rows point at
 * it: its events (deleted with a task) and the tasks a recurring one gave birth to.
 */
describe("the status list widened on a pre-v3.3 DB", () => {
  let dir: string;
  const open = () =>
    getDb({ dbPath: path.join(dir, "store.db"), dataDir: dir } as Parameters<typeof getDb>[0]);

  /** A v3.2 store: no enumerated axis, the old status list, a recurring task, its child, its history. */
  function seed(extraColumn = "") {
    const db = new Database(path.join(dir, "store.db"));
    db.exec(
      CONTROL_PANEL_SCHEMA_SQL.replace(/^ *--.*$/gm, "")
        .replace(",'back_burner'", "")
        .replace("  operator_id TEXT,\n", ""),
    );
    db.exec("DROP INDEX task_back_burner");
    if (extraColumn) {
      db.exec(`ALTER TABLE task ADD COLUMN ${extraColumn}`);
    }
    db.exec(`
      INSERT INTO task (id, text, status, source, recurrence_parent_id, created_at, updated_at)
        VALUES ('weekly', 'water the beds', 'open', 'manual', NULL, 10, 20),
               ('weekly-1', 'water the beds', 'resolved', 'manual', 'weekly', 11, 21);
      INSERT INTO task_event (task_id, ts, kind) VALUES ('weekly', 10, 'created'), ('weekly-1', 21, 'status_changed');
    `);
    db.close();
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-status-check-"));
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the tasks, their history and their recurrence links", () => {
    seed();
    const db = open();
    expect(
      db.prepare("SELECT id, recurrence_parent_id AS parent FROM task ORDER BY id").all(),
    ).toEqual([
      { id: "weekly", parent: null },
      { id: "weekly-1", parent: "weekly" },
    ]);
    expect(db.prepare("SELECT task_id, kind FROM task_event ORDER BY ts").all()).toEqual([
      { task_id: "weekly", kind: "created" },
      { task_id: "weekly-1", kind: "status_changed" },
    ]);
    db.prepare("UPDATE task SET status = 'back_burner' WHERE id = 'weekly'").run();
  });

  it("keeps a column the old list did not know, and leaves the foreign keys on and whole", () => {
    seed("operator_id TEXT DEFAULT 'anna'");
    const db = open();
    expect(db.prepare("SELECT operator_id FROM task WHERE id = 'weekly'").get()).toEqual({
      operator_id: "anna",
    });
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(() =>
      db.prepare("INSERT INTO task_event (task_id, ts, kind) VALUES ('nobody', 1, 'note')").run(),
    ).toThrow(/FOREIGN KEY/);
  });
});

describe("fresh DB axis seed", () => {
  let dir: string;
  afterEach(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("seeds the generic work axis", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-axis-seed-"));
    const db = getDb({
      dbPath: path.join(dir, "store.db"),
      dataDir: dir,
    } as unknown as Parameters<typeof getDb>[0]);
    const ids = (
      db.prepare("SELECT id FROM task_axis ORDER BY position").all() as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    expect(ids).toContain("work");
  });
});

describe("calendarSync.sources config schema", () => {
  const manifest = JSON.parse(
    fs.readFileSync(new URL("../../openclaw.plugin.json", import.meta.url), "utf8"),
  ) as {
    configSchema: {
      properties: {
        calendarSync: { properties: { sources: { items: { type: string; pattern: string } } } };
      };
    };
  };
  const items = manifest.configSchema.properties.calendarSync.properties.sources.items;
  const re = new RegExp(items.pattern);

  it("is an open <provider>.<account> pattern, not an enum", () => {
    expect(items.type).toBe("string");
    expect(items).not.toHaveProperty("enum");
  });

  it("accepts google.primary and outlook.<any account name>", () => {
    for (const ok of ["google.primary", "outlook.work", "outlook.acme", "outlook.my-team_2"]) {
      expect(re.test(ok), ok).toBe(true);
    }
  });

  it("rejects unknown providers and malformed values", () => {
    for (const bad of ["outlook", "outlook.", "yahoo.primary", "outlook.a.b", "google primary"]) {
      expect(re.test(bad), bad).toBe(false);
    }
  });
});

/** A store from before `back_burner`: the status CHECK lists five values, and the axis CHECK is already gone. */
describe("getDb() on a store from before the back_burner status", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-status-test-"));
    const seed = new Database(path.join(dir, "store.db"));
    seed.exec(`
      CREATE TABLE briefing_pass (id TEXT PRIMARY KEY, date TEXT NOT NULL, pass_number INTEGER NOT NULL,
        delivered_to_user_at INTEGER, initial_task_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE task (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        context_md TEXT,
        status TEXT NOT NULL CHECK (status IN ('open','in_progress','resolved','dropped','dismissed')),
        source TEXT NOT NULL,
        source_ref TEXT,
        briefing_pass_id TEXT REFERENCES briefing_pass(id),
        priority_axis TEXT,
        priority_rank INTEGER NOT NULL DEFAULT 50,
        carry_days INTEGER NOT NULL DEFAULT 0,
        age_seconds INTEGER NOT NULL DEFAULT 0,
        due_date TEXT,
        dismissal_kind TEXT,
        dismissal_note TEXT,
        est_minutes INTEGER,
        hands TEXT,
        inferred_signal_json TEXT,
        metadata_json TEXT,
        recurrence_rule_text TEXT,
        recurrence_parent_id TEXT REFERENCES task(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE TABLE task_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT
      );
      INSERT INTO task (id, text, status, source, recurrence_parent_id, created_at, updated_at)
        VALUES ('weekly', 'water the plants', 'open', 'manual', NULL, 1, 1);
      INSERT INTO task_event (task_id, ts, kind) VALUES ('weekly', 1, 'created'), ('weekly', 2, 'note');
    `);
    seed.close();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfgOf = (): Parameters<typeof getDb>[0] =>
    ({ dataDir: dir, dbPath: path.join(dir, "store.db") }) as Parameters<typeof getDb>[0];

  it("keeps the history of every task", () => {
    const db = getDb(cfgOf());
    expect(db.prepare("SELECT kind FROM task_event ORDER BY id").all()).toEqual([
      { kind: "created" },
      { kind: "note" },
    ]);
    db.exec("UPDATE task SET status = 'back_burner' WHERE id = 'weekly'");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("opens when a task repeats another one", () => {
    const seed = new Database(path.join(dir, "store.db"));
    seed.exec(`INSERT INTO task (id, text, status, source, recurrence_parent_id, created_at, updated_at)
      VALUES ('weekly-2', 'water the plants', 'open', 'manual', 'weekly', 2, 2)`);
    seed.close();
    const db = getDb(cfgOf());
    expect(
      db.prepare("SELECT recurrence_parent_id AS p FROM task WHERE id = 'weekly-2'").get(),
    ).toEqual({ p: "weekly" });
  });
});

describe("a task added with metadata null", () => {
  it("does not stop the store from opening the next time", () => {
    const cfg = setupInMemoryConfig();
    try {
      addTask(cfg, { id: "t1", text: "a task", metadata: null });
      closeDb();
      expect(() => getDb(cfg)).not.toThrow();
    } finally {
      cfg.cleanup();
    }
  });
});

// ClawHub 0.1.1 finding: older versions stored `metadata: null` as the JSON text "null", and the start-up clean-up
// then threw on Object.keys(null), so the store would not open again. Such rows are still on disk.
describe("a stored task whose metadata is the JSON text null, an array or a number", () => {
  it("does not stop the store from opening the next time", () => {
    const cfg = setupInMemoryConfig();
    try {
      addTask(cfg, { id: "t1", text: "a task" });
      addTask(cfg, { id: "t2", text: "a task" });
      addTask(cfg, { id: "t3", text: "a task" });
      const db = getDb(cfg);
      db.prepare("UPDATE task SET metadata_json = 'null' WHERE id = 't1'").run();
      db.prepare(`UPDATE task SET metadata_json = '["todoist_x"]' WHERE id = 't2'`).run();
      db.prepare("UPDATE task SET metadata_json = '5' WHERE id = 't3'").run();
      closeDb();
      expect(() => getDb(cfg)).not.toThrow();
      const rows = getDb(cfg).prepare("SELECT id, metadata_json AS m FROM task ORDER BY id").all();
      expect(rows).toEqual([
        { id: "t1", m: "null" },
        { id: "t2", m: '["todoist_x"]' },
        { id: "t3", m: "5" },
      ]);
    } finally {
      cfg.cleanup();
    }
  });
});
