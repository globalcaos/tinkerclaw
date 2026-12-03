import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
// The `close` subcommand DELETES files, and its only input is a task id that
// gets interpolated into a path. These tests pin the guard: an id may not escape
// the temp dir, a symlink is never followed, and a file this tool did not create
// is never removed — while a genuine task database still is.
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openTaskStore } from "../scripts/store.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOPPER = join(HERE, "..", "scripts", "shopper.mjs");

function shopper(args, sandbox) {
  const r = spawnSync("node", ["--experimental-sqlite", SHOPPER, ...args], {
    env: { ...process.env, AMAZON_SHOPPER_TMPDIR: sandbox },
    encoding: "utf8",
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const close = (taskId, sandbox) => shopper(["close", taskId], sandbox);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ashop-close-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sandbox = join(dir, "sandbox");
  mkdirSync(sandbox);
  writeFileSync(join(dir, "victim.db"), "important data");
  return { dir, sandbox };
}

test("a traversing task id is refused before any path is touched", (t) => {
  const { dir, sandbox } = fixture(t);
  const victim = join(dir, "victim.db");
  const r = close("../../victim", sandbox);
  assert.notEqual(r.code, 0, "must exit non-zero");
  assert.match(r.stderr, /invalid task id/);
  assert.ok(existsSync(victim), "a file outside the temp dir must survive");
});

test("a symlink standing in for the task database is never followed", (t) => {
  const { dir, sandbox } = fixture(t);
  const victim = join(dir, "victim.db");
  symlinkSync(victim, join(sandbox, "amazon-shopper-aaaaaaaaaaaa.db"));
  const r = close("aaaaaaaaaaaa", sandbox);
  assert.match(r.stdout, /refused: symlink/);
  assert.ok(existsSync(victim), "the symlink target must survive");
});

test("a file this tool did not create is not deleted", (t) => {
  const { sandbox } = fixture(t);
  const decoy = join(sandbox, "amazon-shopper-bbbbbbbbbbbb.db");
  writeFileSync(decoy, "not a database");
  const r = close("bbbbbbbbbbbb", sandbox);
  assert.match(r.stdout, /refused: not a task file of this tool/);
  assert.ok(existsSync(decoy), "a non-SQLite file must survive");
});

test("someone else's SQLite database with a matching name is not deleted, nor are its journals", (t) => {
  const { sandbox } = fixture(t);
  const path = join(sandbox, "amazon-shopper-dddddddddddd.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE task (id TEXT); INSERT INTO task VALUES ('dddddddddddd');");
  db.close();
  writeFileSync(path + "-wal", "");
  const r = close("dddddddddddd", sandbox);
  assert.match(r.stdout, /refused: not a task file of this tool/);
  assert.ok(existsSync(path), "the database must survive");
  assert.ok(existsSync(path + "-wal"), "its journal must survive");
});

test("journals with no database beside them stay", (t) => {
  const { sandbox } = fixture(t);
  const wal = join(sandbox, "amazon-shopper-eeeeeeeeeeee.db-wal");
  writeFileSync(wal, "whose?");
  close("eeeeeeeeeeee", sandbox);
  assert.ok(existsSync(wal));
});

test("a genuine task database is still deleted, with its journals", (t) => {
  const { sandbox } = fixture(t);
  const path = join(sandbox, "amazon-shopper-cccccccccccc.db");
  const store = openTaskStore(path);
  store.createTask({ id: "cccccccccccc", keywords: "ph minus" });
  store.close();
  writeFileSync(path + "-shm", "");
  const r = close("cccccccccccc", sandbox);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /"closed":true/);
  assert.deepEqual(readdirSync(sandbox), []);
});

test("a task file whose name was changed to another id is not deleted", (t) => {
  const { sandbox } = fixture(t);
  const path = join(sandbox, "amazon-shopper-ffffffffffff.db");
  const store = openTaskStore(path);
  store.createTask({ id: "aaaaaaaaaaaa", keywords: "ph minus" });
  store.close();
  assert.match(close("ffffffffffff", sandbox).stdout, /refused/);
  assert.ok(existsSync(path));
});

test("a command with an unknown task id creates no file and changes no foreign database", (t) => {
  const { sandbox } = fixture(t);
  const r = shopper(["inspect", "gggggggggggg"], sandbox);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /task gggggggggggg not found/);
  assert.deepEqual(readdirSync(sandbox), []);

  const path = join(sandbox, "amazon-shopper-hhhhhhhhhhhh.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE mine (x)");
  db.close();
  const before = readFileSync(path);
  assert.notEqual(shopper(["inspect", "hhhhhhhhhhhh"], sandbox).code, 0);
  assert.deepEqual(readFileSync(path), before);
});
