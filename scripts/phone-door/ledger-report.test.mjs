// node --test scripts/phone-door/ledger-report.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { formatReport, median, readLedger, summarize } from "./ledger-report.mjs";

const H = 3_600_000;
const day = new Date(2026, 10, 28, 8, 0, 0).getTime(); // local 08:00
const s = (pct, charging = false) => ({ pct, charging, net: "wifi" });

const rec = (kind, startAt, endAt, start, end, extra = {}) => ({
  kind,
  startAt,
  endAt,
  start,
  end,
  ...extra,
});

// 08:00 push (link 45 s), 10:00 push gave up, 12:00-13:00 on screen, 15:00 push.
const records = [
  rec("wake", day, day + 46_000, s(90), s(90), {
    reason: "push",
    linkMs: 45_000,
    linkAwakeMs: 44_000,
    rxBytes: 2_000,
    txBytes: 1_000,
    ended: "idle-drop",
  }),
  rec("wake", day + 2 * H, day + 2 * H + 30_000, s(88), s(88), {
    reason: "push",
    ended: "gave-up",
  }),
  rec("fg", day + 4 * H, day + 5 * H, s(86), s(80)),
  rec("wake", day + 4 * H, day + 5 * H + 60_000, s(86), s(80), {
    reason: "foreground",
    linkMs: 3_600_000,
    linkAwakeMs: 3_500_000,
    ended: "idle-drop",
  }),
  rec("wake", day + 7 * H, day + 7 * H + 50_000, s(79), s(79, true), {
    reason: "push",
    linkMs: 47_000,
    linkAwakeMs: 12_000,
    rxBytes: 500,
    ended: "idle-drop",
  }),
];

describe("ledger report", () => {
  it("median", () => {
    assert.equal(median([]), null);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
  });

  it("per day: wakes by reason, medians, bytes, drain off and on screen", () => {
    const [d, ...rest] = summarize(records, { days: 7, now: day + 10 * H });
    assert.equal(rest.length, 0);
    assert.deepEqual(d.wakes, { push: 3, foreground: 1 });
    assert.deepEqual(d.ended, { "idle-drop": 3, "gave-up": 1 });
    assert.deepEqual(d.link.push.wall, [45_000, 47_000]);
    assert.deepEqual(d.link.push.awake, [44_000, 12_000]);
    assert.equal(d.rx, 2_500);
    assert.equal(d.tx, 1_000);
    // On screen: 86 -> 80 inside 12:00-13:00.
    assert.equal(d.on.pct, 6);
    assert.ok(Math.abs(d.on.hours - 1) < 1e-9);
    // Off screen: 90 -> 88 -> 86 and 80 -> 79; the charging reading at 15:00 is left out.
    assert.equal(d.off.pct, 5);
    const text = formatReport([d]);
    assert.match(text, /wakes: push 3, foreground 1/);
    assert.match(text, /push 46\.0 s wall \/ 28\.0 s awake/);
    assert.match(text, /drain: off screen .* %\/h .* on screen 6\.00 %\/h over 1\.0 h/);
  });

  it("current by state, from the charge counter", () => {
    // uAh readings. 12:00-13:00 on screen (500 mAh), a 3 min tail with the link up and the screen off
    // (7 mAh), asleep until 15:00 (13 mAh in 117 min), a 60 s push wake (3 mAh), then a wake that starts
    // with the screen on: the hour before it is the phone in use, not ours to count.
    const c = (chargeUah, screenOn, charging = false) => ({
      pct: 80,
      charging,
      chargeUah,
      screenOn,
    });
    const recs = [
      rec("fg", day + 4 * H, day + 5 * H, c(3_000_000, true), c(2_500_000, false)),
      rec("wake", day + 4 * H, day + 5 * H + 180_000, c(3_000_000, true), c(2_493_000, false), {
        reason: "foreground",
      }),
      rec("wake", day + 7 * H, day + 7 * H + 60_000, c(2_480_000, false), c(2_477_000, false), {
        reason: "push",
      }),
      rec("wake", day + 8 * H, day + 8 * H + 60_000, c(2_400_000, true), c(2_390_000, true), {
        reason: "push",
      }),
      // A reading taken on the charger is never one end of a measured stretch.
      rec(
        "wake",
        day + 9 * H,
        day + 9 * H + 60_000,
        c(2_380_000, false),
        c(2_390_000, false, true),
        {
          reason: "push",
        },
      ),
    ];
    const [d] = summarize(recs, { days: 7, now: day + 12 * H });
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);
    near(d.cur.on.uah, 500_000);
    near(d.cur.on.hours, 1);
    near(d.cur.link.uah, 7_000 + 3_000);
    near(d.cur.link.hours, 240 / 3600);
    near(d.cur.asleep.uah, 13_000);
    near(d.cur.asleep.hours, 2 - 3 / 60);
    // 15:01 -> 16:00 (77 mAh) and the 16:00 wake itself (10 mAh): the screen was on, not in our app.
    // 16:01 -> 17:00 starts with the screen on too (10 mAh).
    near(d.cur.other.uah, 77_000 + 10_000 + 10_000);
    const text = formatReport([d]);
    assert.match(text, /current: on screen 500 mA over 1\.00 h/);
    assert.match(text, /link up, screen off 150 mA over 0\.07 h/);
    assert.match(text, /asleep 6\.7 mA over 1\.95 h/);
  });

  it("network download: the relay's bytes are counted twice by Android", () => {
    const w = (extra) => rec("wake", day, day + 60_000, s(90), s(90), { reason: "push", ...extra });
    // No relay count in the record: download is about rx minus tx.
    const [a] = summarize([w({ rxBytes: 88_000, txBytes: 42_000 })], { days: 7, now: day + H });
    assert.equal(a.net, 46_000);
    assert.equal(a.netExact, false);
    // With the relay's own count: exact.
    const [b] = summarize([w({ rxBytes: 88_000, txBytes: 42_000, relayBytes: 41_000 })], {
      days: 7,
      now: day + H,
    });
    assert.equal(b.net, 47_000);
    assert.equal(b.netExact, true);
    assert.match(formatReport([b]), /network download 47 kB/);
    assert.match(formatReport([a]), /network download about 46 kB/);
  });

  it("with the app's clocks and CPU time: awake share and our CPU per state", () => {
    const c = (chargeUah, el, up, cpu, ps = 100) => ({
      pct: 80,
      charging: false,
      screenOn: false,
      chargeUah,
      el,
      up,
      cpu,
      ps,
    });
    const recs = [
      // A 100 s push wake: awake throughout, 2 s of our CPU.
      rec(
        "wake",
        day,
        day + 100_000,
        c(3_000_000, 1_000_000, 500_000, 9_000),
        c(2_996_000, 1_100_000, 600_000, 11_000),
        {
          reason: "push",
        },
      ),
      // Then 1000 s with no link: the phone slept for 900 of them and we used 0.1 s of CPU.
      rec(
        "wake",
        day + 1_100_000,
        day + 1_200_000,
        c(2_994_000, 2_100_000, 700_000, 11_100),
        c(2_990_000, 2_200_000, 800_000, 13_100),
        {
          reason: "push",
        },
      ),
      // A new process (ps differs): its CPU count is not compared with the old one's.
      rec(
        "wake",
        day + 2_200_000,
        day + 2_300_000,
        c(2_988_000, 3_200_000, 900_000, 50, 3_150_000),
        c(2_984_000, 3_300_000, 1_000_000, 2_050, 3_150_000),
        {
          reason: "push",
        },
      ),
    ];
    const [d] = summarize(recs, { days: 7, now: day + 2 * H });
    assert.equal(d.cur.link.elMs, 300_000);
    assert.equal(d.cur.link.upMs, 300_000);
    assert.equal(d.cur.link.cpuMs, 6_000);
    assert.equal(d.cur.asleep.elMs, 2_000_000);
    assert.equal(d.cur.asleep.upMs, 200_000);
    // Only the first gap has two readings of one process.
    assert.equal(d.cur.asleep.cpuElMs, 1_000_000);
    assert.equal(d.cur.asleep.cpuMs, 100);
    const text = formatReport([d]);
    assert.match(text, /link up, screen off 144 mA over 0\.08 h \(awake 100 %, our CPU 2\.0 %\)/);
    assert.match(text, /asleep 7\.2 mA over 0\.56 h \(awake 10 %, our CPU 0\.0 %\)/);
  });

  it("push wakes: the pauses between commands and the idle time after the last", () => {
    const w = (startAt, ms, invokes) =>
      rec("wake", startAt, startAt + ms, s(90), s(90), {
        reason: "push",
        ms,
        invokes,
        invokeCount: invokes.length,
      });
    const recs = [
      // say at 1 s (0.3 s), notify 4 s after it ended, badge 40 s after that; dropped 45 s after the badge.
      w(day, 91_000, [
        { command: "jarvis.say", ms: 300, at: 1_000 },
        { command: "jarvis.notify", ms: 100, at: 5_300 },
        { command: "jarvis.badge", ms: 100, at: 45_400 },
      ]),
      // one command, dropped 45 s after it
      w(day + H, 46_200, [{ command: "jarvis.badge", ms: 200, at: 1_000 }]),
      // an old record: no arrival times, so it adds nothing
      w(day + 2 * H, 60_000, [{ command: "jarvis.badge", ms: 200 }]),
    ];
    const [d] = summarize(recs, { days: 7, now: day + 5 * H });
    assert.deepEqual(d.gaps, [4_000, 40_000]);
    assert.deepEqual(d.tails, [45_500, 45_000]);
    assert.match(
      formatReport([d]),
      /push wakes: 2 pause\(s\) between commands, median 22\.0 s, 9 in 10 under 40\.0 s, under 15 s: 50 % · idle after the last command: median 45\.3 s/,
    );
  });

  it("the window leaves out older days", () => {
    assert.equal(summarize(records, { days: 1, now: day + 30 * H }).length, 0);
    assert.equal(formatReport([]), "No ledger records in that window.\n");
  });

  it("reads both files and skips torn lines", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-report-"));
    try {
      fs.writeFileSync(path.join(dir, "ledger.jsonl.1"), `${JSON.stringify(records[0])}\n{"torn`);
      fs.writeFileSync(path.join(dir, "ledger.jsonl"), `${JSON.stringify(records[1])}\n`);
      assert.equal(readLedger(dir).length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
