// node --test scripts/own-usage.test.mjs
// One person's own agent: the owner's row from the ledger, the other hosts' people joined by day
// name, the peers file, the `report` command, and the page server's /api/usage route.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { dayMinus, usageDayIn } from "./hive-door/usage.mjs";
import {
  cleanPeerReport,
  fetchPeer,
  ownUsageReport,
  readOwnHours,
  readPeersConfig,
} from "./own-usage.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TZ = "Europe/Madrid";
// A Wednesday in winter: Madrid is one hour ahead of UTC.
const NOW = new Date("2026-11-18T12:00:00Z");
let tmp;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "own-usage-"));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A ledger with the columns the report reads; `calls` are [startedAt, input, output, read, write]. */
async function makeLedger(file, calls) {
  const { DatabaseSync } = await import("node:sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE calls (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER)`);
  const ins = db.prepare(
    `INSERT INTO calls (started_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const c of calls) {
    ins.run(...c);
  }
  db.close();
}

/** A command that prints `report` and, on stderr, the arguments it was given. */
function peerScript(name, report) {
  const file = path.join(tmp, name);
  fs.writeFileSync(
    file,
    `process.stderr.write(JSON.stringify(process.argv.slice(2)));\n` +
      `process.stdout.write(${JSON.stringify(JSON.stringify(report))});\n`,
  );
  return file;
}

const OFFICE = {
  generatedAt: "2026-11-18T11:59:00.000Z",
  days: ["2026-11-16", "2026-11-17", "2026-11-18"],
  rows: [
    { id: "ada", name: "Ada", status: "active", daily: [5, 0, 7] },
    { id: "bob", name: "Bob", status: "revoked", daily: [0, 2, 0] },
  ],
};

describe("ownUsageReport", () => {
  it("files the owner's hours under usage days that start at 07:00 in the named zone", () => {
    const r = ownUsageReport({
      hours: [
        { hour: "2026-11-16T05", calls: 1, total: 10 }, // 06:00 in Madrid: still Sunday's day
        { hour: "2026-11-16T06", calls: 2, total: 20 }, // 07:00 in Madrid: Monday's day
        { hour: "2026-11-18T09", calls: 1, total: 5 },
      ],
      timeZone: TZ,
      now: NOW,
    });
    assert.deepEqual(r.days, ["2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18"]);
    assert.deepEqual(r.rows, [
      { id: "self", name: "Me", status: "active", self: true, daily: [10, 20, 0, 5] },
    ]);
    assert.deepEqual(r.ledger, { found: true, calls: 4, since: "2026-11-15" });
    assert.equal(r.today, "2026-11-18");
    assert.deepEqual(r.reset, { weekday: 1, hour: 7 });
  });

  it("puts the other hosts' people first, in their order, and the owner last", () => {
    const r = ownUsageReport({
      hours: [{ hour: "2026-11-17T10", calls: 3, total: 900 }],
      peers: [{ id: "office", report: cleanPeerReport(OFFICE) }],
      selfName: "Grace",
      timeZone: TZ,
      now: NOW,
    });
    assert.deepEqual(
      r.rows.map((x) => [x.id, x.name, x.status, x.self === true]),
      [
        ["office:ada", "Ada", "active", false],
        ["office:bob", "Bob", "revoked", false],
        ["self", "Grace", "active", true],
      ],
    );
    assert.deepEqual(r.peers, [
      { id: "office", ok: true, people: 2, generatedAt: OFFICE.generatedAt },
    ]);
  });

  it("leaves out the door checks' test people that a peer on an older build still sends", () => {
    const withTest = {
      ...OFFICE,
      rows: [
        ...OFFICE.rows,
        { id: "zz-check-user", name: "ZZ-User", status: "deleted", daily: [0, 211088, 0] },
      ],
    };
    const r = ownUsageReport({
      hours: [],
      peers: [{ id: "office", report: cleanPeerReport(withTest) }],
      selfName: "Grace",
      timeZone: TZ,
      now: NOW,
    });
    assert.deepEqual(
      r.rows.map((x) => x.id),
      ["office:ada", "office:bob", "self"],
    );
  });

  it("joins a peer's numbers by day name: a longer or shorter axis does not shift them", () => {
    const early = ownUsageReport({
      hours: [{ hour: "2026-11-13T10", calls: 1, total: 1 }], // the owner starts three days before
      peers: [{ id: "office", report: cleanPeerReport(OFFICE) }],
      timeZone: TZ,
      now: NOW,
    });
    assert.equal(early.days[0], "2026-11-13");
    assert.deepEqual(early.rows[0].daily, [0, 0, 0, 5, 0, 7]);
    // The peer's clock is a day behind: it has no column for today, which counts as zero.
    const behind = { ...OFFICE, days: ["2026-11-15", "2026-11-16", "2026-11-17"] };
    const late = ownUsageReport({
      hours: [{ hour: "2026-11-18T10", calls: 1, total: 1 }],
      peers: [{ id: "office", report: cleanPeerReport(behind) }],
      timeZone: TZ,
      now: NOW,
    });
    assert.deepEqual(late.days, ["2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18"]);
    assert.deepEqual(late.rows[0].daily, [5, 0, 7, 0]);
    assert.deepEqual(late.rows.at(-1).daily, [0, 0, 0, 1]);
  });

  it("a peer that did not answer adds no rows and is named", () => {
    const r = ownUsageReport({
      hours: [],
      peers: [{ id: "office", error: "no answer in time" }],
      timeZone: TZ,
      now: NOW,
    });
    assert.deepEqual(
      r.rows.map((x) => x.id),
      ["self"],
    );
    assert.deepEqual(r.peers, [{ id: "office", ok: false, error: "no answer in time" }]);
  });

  it("no ledger: says so, and still answers with a report", () => {
    const r = ownUsageReport({ hours: null, timeZone: TZ, now: NOW });
    assert.equal(r.ledger.found, false);
    assert.deepEqual(r.days, ["2026-11-18"]);
    assert.deepEqual(r.rows[0].daily, [0]);
  });

  it("keeps about a year of days, however old the first call is", () => {
    const r = ownUsageReport({
      hours: [{ hour: "2020-01-01T10", calls: 1, total: 1 }],
      timeZone: TZ,
      now: NOW,
    });
    assert.equal(r.days.length, 400);
    assert.equal(r.days.at(-1), "2026-11-18");
  });
});

describe("cleanPeerReport", () => {
  it("refuses what is not a report, and a report with a day that is not a day", () => {
    assert.equal(cleanPeerReport(null), null);
    assert.equal(cleanPeerReport({ days: [], rows: "x" }), null);
    assert.equal(cleanPeerReport({ days: ["2026-11-18", "tomorrow"], rows: [] }), null);
  });

  it("keeps only numbers a chart can draw, and a name for every row", () => {
    const r = cleanPeerReport({
      days: ["2026-11-17", "2026-11-18"],
      rows: [
        { id: "ada", daily: [-3, "12"] },
        { id: "bob", name: "Bob", status: "active", daily: [null, 4, 99] },
        { name: "no id", daily: [1, 1] },
        { id: "eve", daily: "many" },
      ],
    });
    assert.deepEqual(r.rows, [
      { id: "ada", name: "ada", status: null, daily: [0, 12] },
      { id: "bob", name: "Bob", status: "active", daily: [0, 4] },
    ]);
  });

  it("cuts the oldest days of a long report and keeps the numbers under their days", () => {
    const days = Array.from({ length: 402 }, (_, i) =>
      new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
    );
    const r = cleanPeerReport({ days, rows: [{ id: "ada", daily: days.map((_, i) => i) }] });
    assert.equal(r.days.length, 400);
    assert.equal(r.days[0], days[2]);
    assert.equal(r.rows[0].daily[0], 2);
    assert.equal(r.rows[0].daily.at(-1), 401);
  });
});

describe("readPeersConfig", () => {
  it("no file: no peers and nothing to report", () => {
    assert.deepEqual(readPeersConfig(path.join(tmp, "none.json")), {
      selfName: null,
      peers: [],
      problems: [],
    });
  });

  it("drops an entry that is not an id plus a list of words, and says which", () => {
    const file = path.join(tmp, "peers.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        selfName: "  Grace  ",
        peers: [
          { id: "office", argv: ["ssh", "office", "node", "usage.mjs", "report"] },
          { id: "Bad Id", argv: ["true"] },
          { id: "shell", argv: "ssh office node usage.mjs report" },
          { id: "office", argv: ["true"] },
          { id: "empty", argv: [] },
        ],
      }),
    );
    const c = readPeersConfig(file);
    assert.equal(c.selfName, "Grace");
    assert.deepEqual(c.peers, [
      { id: "office", argv: ["ssh", "office", "node", "usage.mjs", "report"] },
    ]);
    assert.equal(c.problems.length, 4);
  });

  it("a file that is not JSON: no peers, one problem", () => {
    const file = path.join(tmp, "broken.json");
    fs.writeFileSync(file, "{ nope");
    const c = readPeersConfig(file);
    assert.deepEqual(c.peers, []);
    assert.equal(c.problems.length, 1);
  });
});

describe("fetchPeer", () => {
  it("runs the command with the zone added and returns its report", async () => {
    const script = peerScript("peer-ok.mjs", OFFICE);
    const seen = path.join(tmp, "seen-argv.json");
    // The wrapper keeps what the command was given, so the test can read it.
    const wrap = path.join(tmp, "wrap.mjs");
    fs.writeFileSync(
      wrap,
      `import { spawnSync } from "node:child_process";\nimport fs from "node:fs";\n` +
        `const r = spawnSync(process.execPath, process.argv.slice(2));\n` +
        `fs.writeFileSync(${JSON.stringify(seen)}, String(r.stderr));\n` +
        `process.stdout.write(r.stdout);\n`,
    );
    const p = { id: "office", argv: [process.execPath, wrap, script, "report"] };
    const a = await fetchPeer(p, TZ);
    assert.deepEqual(a.report.rows[0], {
      id: "ada",
      name: "Ada",
      status: "active",
      daily: [5, 0, 7],
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(seen, "utf8")), ["report", "--tz", TZ]);
    // A zone with shell syntax in it is not passed on: the far end of an ssh command is a shell.
    await fetchPeer(p, "Europe/Madrid; id");
    assert.deepEqual(JSON.parse(fs.readFileSync(seen, "utf8")), ["report"]);
  });

  it("a command that fails, prints something else or never answers is an error, not a throw", async () => {
    const node = process.execPath;
    // Script files, not `node -e`: node would read the added --tz as an option of its own.
    const script = (name, body) => {
      const file = path.join(tmp, name);
      fs.writeFileSync(file, body);
      return file;
    };
    const fail = await fetchPeer(
      { id: "a", argv: [node, script("peer-fail.mjs", "process.exit(3);\n")] },
      TZ,
    );
    assert.equal(fail.report, undefined);
    assert.match(fail.error, /Command failed/);
    // The reason is the telling line of the command's error output, not the command line.
    const missing = await fetchPeer(
      {
        id: "a2",
        argv: [
          node,
          script(
            "peer-missing.mjs",
            "console.error('node:internal\\n  throw err;\\n\\nError: Cannot find module usage.mjs\\n    at x\\n\\nNode.js v24');\nprocess.exit(1);\n",
          ),
        ],
      },
      TZ,
    );
    assert.equal(missing.error, "exit 1: Error: Cannot find module usage.mjs");
    const other = await fetchPeer(
      { id: "b", argv: [node, script("peer-hello.mjs", "console.log('hello');\n")] },
      TZ,
    );
    assert.equal(other.error, "not a usage report");
    const slow = await fetchPeer(
      { id: "c", argv: [node, script("peer-slow.mjs", "setTimeout(() => {}, 60000);\n")] },
      TZ,
      { timeoutMs: 300 },
    );
    assert.equal(slow.error, "no answer in time");
    const gone = await fetchPeer({ id: "d", argv: [path.join(tmp, "no-such-command")] }, TZ);
    assert.ok(gone.error);
  });
});

describe("the ledger and the report command", () => {
  it("readOwnHours sums the four token counts per UTC hour; no file is null", async () => {
    const file = path.join(tmp, "ledger-a.sqlite");
    await makeLedger(file, [
      ["2026-11-17T10:05:00.000Z", 1, 2, 3, 4],
      ["2026-11-17T10:55:00.000Z", 10, null, 0, 0],
      ["2026-11-17T11:00:00.000Z", 0, 0, 0, 7],
    ]);
    assert.deepEqual(await readOwnHours(file), [
      { hour: "2026-11-17T10", calls: 2, total: 20 },
      { hour: "2026-11-17T11", calls: 1, total: 7 },
    ]);
    assert.equal(await readOwnHours(path.join(tmp, "none.sqlite")), null);
  });

  it("counts only committed appends, including late calls and gaps, across report runs", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const file = path.join(tmp, "delta.sqlite");
    const cache = file + ".own-hours.json";
    const readState = () => JSON.parse(fs.readFileSync(cache, "utf8")).state;
    await makeLedger(file, [["2026-11-17T10:12:00Z", 1, 2, null, 3]]);
    const writer = new DatabaseSync(file);
    try {
      writer.exec("PRAGMA journal_mode=WAL");
      const initial = await readOwnHours(file);
      assert.equal(readState().id, 1);
      const old = fs.readFileSync(cache);
      assert.equal(fs.statSync(cache).mode & 0o777, 0o600);
      writer.exec(
        "BEGIN; INSERT INTO calls(started_at,input_tokens) VALUES ('2026-11-17T10:02:00Z', 11)",
      );
      assert.deepEqual(await readOwnHours(file), initial);
      assert.equal(readState().stamp, JSON.parse(old).state.stamp);
      assert.deepEqual(fs.readFileSync(cache), old);
      writer.exec(`COMMIT;
        INSERT INTO calls(id,started_at,output_tokens) VALUES(30000,'2026-11-16T05:23:00Z', 9);
        INSERT INTO calls(started_at,output_tokens) VALUES ('bad date', 1234)`);
      const expected = [
        { hour: "2026-11-16T05", calls: 1, total: 9 },
        { hour: "2026-11-17T10", calls: 2, total: 17 },
      ];
      assert.deepEqual(await readOwnHours(file), expected);
      assert.equal(readState().id, 30001);
      assert.deepEqual(await readOwnHours(file), expected);
      fs.writeFileSync(cache, '{"state":');
      assert.deepEqual(await readOwnHours(file), expected);
      const broken = JSON.parse(fs.readFileSync(cache, "utf8"));
      broken.state.hours[0].total++;
      fs.writeFileSync(cache, JSON.stringify(broken));
      assert.deepEqual(await readOwnHours(file), expected);
    } finally {
      writer.close();
    }
  });

  it("uses the saved prefix with real call ids, ignored inserts and a new connection", async (t) => {
    if (process.platform !== "linux" || !fs.existsSync("/proc/thread-self/io")) return t.skip();
    const { DatabaseSync } = await import("node:sqlite");
    const file = path.join(tmp, "named.sqlite");
    const dir = file + ".own-hours.json.measure";
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE calls(id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT UNIQUE NOT NULL,
        started_at TEXT, input_tokens INTEGER, output_tokens INTEGER,
        cache_read_tokens INTEGER, cache_write_tokens INTEGER)`);
    const add = db.prepare(
      "INSERT OR IGNORE INTO calls(call_id,started_at,input_tokens) VALUES (?, '2026-11-17T10:12:00Z', ?)",
    );
    try {
      add.run("first-call", 1);
      await readOwnHours(file);
      fs.mkdirSync(dir);
      add.run("first-call", 77);
      add.run("next-call", 4);
      const original = [file, file + "-wal"].map((name) => fs.readFileSync(name));
      assert.deepEqual(await readOwnHours(file), [{ hour: "2026-11-17T10", calls: 2, total: 5 }]);
      assert.deepEqual(
        [file, file + "-wal"].map((name) => fs.readFileSync(name)),
        original,
      );
      const [sample] = fs.readdirSync(dir);
      const stats = JSON.parse(fs.readFileSync(path.join(dir, sample), "utf8"));
      assert.equal(stats.from, 1);
      assert.equal(stats.to, 3);
      assert.ok(stats.bytes > 0);
      assert.ok(!fs.readFileSync(file + ".own-hours.json", "utf8").includes("first-call"));
    } finally {
      db.close();
    }
  });

  it("resumes a cold read after interruption without double counting the prefix", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const file = path.join(tmp, "resume.sqlite");
    await makeLedger(file, []);
    const writer = new DatabaseSync(file);
    writer.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<5000)
      INSERT INTO calls(started_at,input_tokens) SELECT '2026-11-17T10:12:00Z',1 FROM seq`);
    writer.close();
    const cache = file + ".own-hours.json";
    const script = `
      import fs from "node:fs";
      import {readOwnHours} from ${JSON.stringify(new URL("./own-usage.mjs", import.meta.url).href)};
      const rename = fs.renameSync;
      fs.renameSync = (src, dest) => {
        rename(src, dest);
        if (dest === process.argv[1] + ".own-hours.json") process.exit(77);
      };
      await readOwnHours(process.argv[1]);
    `;
    assert.throws(
      () => execFileSync(process.execPath, ["--input-type=module", "-e", script, file]),
      { status: 77 },
    );
    assert.equal(JSON.parse(fs.readFileSync(cache, "utf8")).state.id, 4096);
    assert.deepEqual(await readOwnHours(file), [
      { hour: "2026-11-17T10", calls: 5000, total: 5000 },
    ]);
  });

  it("rebuilds after replacement, truncation, same-inode regrowth and rotation", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const file = path.join(tmp, "replace.sqlite");
    const date = "2026-11-17T10:12:00Z";
    const call = (n) => [date, n, null, null, null];
    await makeLedger(file, [call(1), call(2), call(3)]);
    assert.equal((await readOwnHours(file))[0].total, 6);
    await makeLedger(file + ".new", [call(1), call(99), call(3)]);
    fs.renameSync(file + ".new", file);
    assert.equal((await readOwnHours(file))[0].total, 103);
    // Restore in place with the same endpoints, page count, ids and number of rows.
    await makeLedger(file + ".restore", [call(1), call(72), call(3)]);
    const inode = fs.statSync(file).ino;
    fs.writeFileSync(file, fs.readFileSync(file + ".restore"));
    assert.equal(fs.statSync(file).ino, inode);
    assert.equal((await readOwnHours(file))[0].total, 76);
    const db = new DatabaseSync(file);
    try {
      db.exec("DELETE FROM calls WHERE id > 1");
      assert.deepEqual(await readOwnHours(file), [{ hour: "2026-11-17T10", calls: 1, total: 1 }]);
      db.exec(`DELETE FROM calls; INSERT INTO calls(id,started_at,input_tokens)
        VALUES(1,'${date}',5),(2,'${date}',10)`);
      assert.equal((await readOwnHours(file))[0].total, 15);
      db.exec("DELETE FROM calls");
      assert.deepEqual(await readOwnHours(file), []);
    } finally {
      db.close();
    }
    fs.renameSync(file, file + ".old");
    assert.equal(await readOwnHours(file), null);
    await makeLedger(file, [call(42)]);
    assert.equal((await readOwnHours(file))[0].total, 42);
  });

  it("`report` prints the owner's row and the peers' people; it never writes the ledger", async () => {
    // Dates come from today: the axis ends on the day the command runs.
    const today = usageDayIn(TZ)(new Date());
    const office = { ...OFFICE, days: [dayMinus(today, 2), dayMinus(today, 1), today] };
    const ledger = path.join(tmp, "ledger-b.sqlite");
    await makeLedger(ledger, [[new Date(Date.now() - 3_600_000).toISOString(), 100, 20, 3, 0]]);
    const peers = path.join(tmp, "peers-cli.json");
    fs.writeFileSync(
      peers,
      JSON.stringify({
        selfName: "Grace",
        peers: [{ id: "office", argv: [process.execPath, peerScript("peer-cli.mjs", office)] }],
      }),
    );
    const before = fs.statSync(ledger).mtimeMs;
    const out = execFileSync(
      process.execPath,
      [
        path.join(HERE, "own-usage.mjs"),
        "report",
        "--tz",
        TZ,
        "--ledger",
        ledger,
        "--peers",
        peers,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const r = JSON.parse(out);
    assert.equal(r.timeZone, TZ);
    assert.deepEqual(
      r.rows.map((x) => x.id),
      ["office:ada", "office:bob", "self"],
    );
    const self = r.rows.at(-1);
    assert.equal(self.name, "Grace");
    assert.equal(
      self.daily.reduce((a, b) => a + b, 0),
      123,
    );
    assert.deepEqual(r.days.slice(-3), office.days);
    assert.deepEqual(r.rows[0].daily.slice(-3), [5, 0, 7]);
    assert.equal(fs.statSync(ledger).mtimeMs, before);
  });

  it("`report` with no ledger and no peers file still prints a report", () => {
    const out = execFileSync(
      process.execPath,
      [
        path.join(HERE, "own-usage.mjs"),
        "report",
        "--ledger",
        path.join(tmp, "none.sqlite"),
        "--peers",
        path.join(tmp, "none.json"),
      ],
      { encoding: "utf8" },
    );
    const r = JSON.parse(out);
    assert.equal(r.ledger.found, false);
    assert.deepEqual(
      r.rows.map((x) => x.id),
      ["self"],
    );
  });
});

describe("the page server's /api/usage when a peer does not answer", () => {
  let child, port, flag;
  const get = (urlPath) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        { host: "127.0.0.1", port, path: urlPath, headers: { host: `127.0.0.1:${port}` } },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      r.on("error", reject);
      r.end();
    });
  before(async () => {
    const root = path.join(tmp, "root-partial");
    for (const dir of [
      "scripts/lib",
      "scripts/hive-door",
      "tinker-ui/dist",
      "extensions/tinkerclaw-tinker",
    ]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    for (const f of [
      "tinker-prod-ui.mjs",
      "own-usage.mjs",
      "lib/checkout-drift.mjs",
      "lib/longjob-trail.mjs",
      "../extensions/tinkerclaw-tinker/page-csp-api.mjs",
      "lib/ui-state-merge.mjs",
      "lib/diagram-file.mjs",
      "lib/worker-effort-store.mjs",
      "hive-door/usage.mjs",
      "hive-door/acl.mjs",
      "hive-door/table.mjs",
    ]) {
      fs.copyFileSync(path.join(HERE, f), path.join(root, "scripts", f));
    }
    fs.writeFileSync(path.join(root, "tinker-ui", "dist", "index.html"), "<html></html>");
    const home = path.join(tmp, "home-partial");
    fs.mkdirSync(path.join(home, ".openclaw", "data"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".openclaw", "openclaw.json"),
      JSON.stringify({ gateway: { auth: { token: "t" } } }),
    );
    // The peer fails until the flag file exists: a host that has not been updated yet.
    flag = path.join(tmp, "peer-ready.flag");
    const peer = path.join(tmp, "peer-late.mjs");
    fs.writeFileSync(
      peer,
      `import fs from "node:fs";\nif (!fs.existsSync(${JSON.stringify(flag)})) { console.error("Error: not there yet"); process.exit(1); }\nprocess.stdout.write(${JSON.stringify(JSON.stringify(OFFICE))});\n`,
    );
    fs.writeFileSync(
      path.join(home, ".openclaw", "data", "usage-peers.json"),
      JSON.stringify({ peers: [{ id: "office", argv: [process.execPath, peer] }] }),
    );
    const probe = http.createServer();
    port = await new Promise((resolve) =>
      probe.listen(0, "127.0.0.1", () => resolve(probe.address().port)),
    );
    await new Promise((resolve) => probe.close(resolve));
    const env = {
      ...process.env,
      HOME: home,
      TINKER_PROD_PORT: String(port),
      TINKER_USAGE_PARTIAL_MS: "300",
    };
    delete env.OPENCLAW_STATE_DIR;
    delete env.OPENCLAW_LLM_LEDGER_PATH;
    child = spawn(process.execPath, [path.join(root, "scripts", "tinker-prod-ui.mjs")], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => String(d).includes("production Tinker") && resolve());
      child.on("exit", (code) => reject(new Error(`prod-ui exited ${code}`)));
    });
  });
  after(() => child?.kill());

  it("a report with a failed peer is replaced soon, and the peer's people then appear", async () => {
    const first = JSON.parse((await get("/api/usage")).body);
    assert.deepEqual(
      first.rows.map((x) => x.id),
      ["self"],
    );
    fs.writeFileSync(flag, "1");
    await new Promise((r) => setTimeout(r, 500));
    await get("/api/usage"); // served the kept report, starts a new run
    let ids = [];
    for (let i = 0; i < 40 && !ids.includes("office:ada"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      ids = JSON.parse((await get("/api/usage")).body).rows.map((x) => x.id);
    }
    assert.deepEqual(ids, ["office:ada", "office:bob", "self"]);
  });
});

describe("the page server's /api/usage", () => {
  let child, port, home, counter;

  const get = (urlPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        {
          host: "127.0.0.1",
          port,
          path: urlPath,
          headers: { host: `127.0.0.1:${port}`, ...headers },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      r.on("error", reject);
      r.end();
    });

  before(async () => {
    // A copy of the real script in a temp root, like tinker-prod-ui.origin.test.mjs.
    const root = path.join(tmp, "root");
    for (const dir of [
      "scripts/lib",
      "scripts/hive-door",
      "tinker-ui/dist",
      "extensions/tinkerclaw-tinker",
    ]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    for (const f of [
      "tinker-prod-ui.mjs",
      "own-usage.mjs",
      "lib/checkout-drift.mjs",
      "lib/longjob-trail.mjs",
      "../extensions/tinkerclaw-tinker/page-csp-api.mjs",
      "lib/ui-state-merge.mjs",
      "lib/diagram-file.mjs",
      "lib/worker-effort-store.mjs",
      "hive-door/usage.mjs",
      "hive-door/acl.mjs",
      "hive-door/table.mjs",
    ]) {
      fs.copyFileSync(path.join(HERE, f), path.join(root, "scripts", f));
    }
    fs.writeFileSync(path.join(root, "tinker-ui", "dist", "index.html"), "<html></html>");
    home = path.join(tmp, "home");
    fs.mkdirSync(path.join(home, ".openclaw", "data"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".openclaw", "openclaw.json"),
      JSON.stringify({ gateway: { auth: { token: "test-gateway-token" } } }),
    );
    await makeLedger(path.join(home, ".openclaw", "forensic", "llm-ledger.sqlite"), [
      [new Date(Date.now() - 3_600_000).toISOString(), 40, 2, 0, 0],
    ]);
    // The peer counts its own runs, so the test can tell a kept answer from a new one.
    counter = path.join(tmp, "peer-runs.txt");
    const peer = path.join(tmp, "peer-route.mjs");
    fs.writeFileSync(
      peer,
      `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(counter)}, "x");\n` +
        `process.stdout.write(${JSON.stringify(JSON.stringify(OFFICE))});\n`,
    );
    fs.writeFileSync(
      path.join(home, ".openclaw", "data", "usage-peers.json"),
      JSON.stringify({
        selfName: "Grace",
        peers: [{ id: "office", argv: [process.execPath, peer] }],
      }),
    );
    const probe = http.createServer();
    port = await new Promise((resolve) =>
      probe.listen(0, "127.0.0.1", () => resolve(probe.address().port)),
    );
    await new Promise((resolve) => probe.close(resolve));
    const env = { ...process.env, HOME: home, TINKER_PROD_PORT: String(port) };
    delete env.OPENCLAW_STATE_DIR;
    delete env.OPENCLAW_LLM_LEDGER_PATH;
    child = spawn(process.execPath, [path.join(root, "scripts", "tinker-prod-ui.mjs")], {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => String(d).includes("production Tinker") && resolve());
      child.on("exit", (code) => reject(new Error(`prod-ui exited ${code}`)));
    });
  });

  after(() => {
    child?.kill();
  });

  it("answers this page with the owner's row and the peers' people", async () => {
    const res = await get(`/api/usage?tz=${encodeURIComponent(TZ)}`);
    assert.equal(res.status, 200);
    const r = JSON.parse(res.body);
    assert.equal(r.timeZone, TZ);
    assert.deepEqual(
      r.rows.map((x) => [x.id, x.name]),
      [
        ["office:ada", "Ada"],
        ["office:bob", "Bob"],
        ["self", "Grace"],
      ],
    );
    assert.equal(
      r.rows.at(-1).daily.reduce((a, b) => a + b, 0),
      42,
    );
    assert.equal(r.ledger.found, true);
  });

  it("serves the kept answer to the next request: the command does not run again", async () => {
    const first = JSON.parse((await get(`/api/usage?tz=${encodeURIComponent(TZ)}`)).body);
    const again = JSON.parse((await get(`/api/usage?tz=${encodeURIComponent(TZ)}`)).body);
    assert.equal(again.generatedAt, first.generatedAt);
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
  });

  it("refuses another site's page, a sandboxed frame and a domain-name Host", async () => {
    const p = `/api/usage?tz=${encodeURIComponent(TZ)}`;
    assert.equal((await get(p, { origin: "https://evil.example" })).status, 403);
    assert.equal((await get(p, { origin: "null" })).status, 403);
    const host = `attacker.example:${port}`;
    assert.equal((await get(p, { host, origin: `http://${host}` })).status, 403);
    assert.equal(fs.readFileSync(counter, "utf8"), "x");
  });

  it("a zone name that is not a zone word falls back to this machine's zone", async () => {
    const res = await get(`/api/usage?tz=${encodeURIComponent("Europe/Madrid; id")}`);
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});
