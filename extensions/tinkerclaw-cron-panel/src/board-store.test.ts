/**
 * FORK 2026-08-18 — behavioural gate on the board merge engine.
 *
 * Everything here is about the three invariants board-store.ts exists to hold:
 * identity survives a bumped counter, a dismissal is never silently overridden,
 * and an unread board compounds while a read one retires what stopped recurring.
 * Report files are written into a temp cronDir so no real cron data is touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeItem,
  boardDigest,
  boardDir,
  boardPath,
  dismissItem,
  ingestBoard,
  markRead,
  pinItem,
  readBoard,
  reorderItems,
  sortBoardItems,
  summarizeBoard,
  writeBoard,
} from "./board-store.js";
import { RESOLVE_AFTER_MISSED_RUNS } from "./board-types.js";
import type { CronPanelResolvedConfig } from "./cron-data.js";

const JOB = "test-cron";
const tmpRoots: string[] = [];

function makeCfg(): CronPanelResolvedConfig {
  const cronDir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-board-"));
  tmpRoots.push(cronDir);
  return {
    cronDir,
    jobsPath: path.join(cronDir, "jobs.json"),
    statePath: path.join(cronDir, "jobs-state.json"),
    reportsDir: path.join(cronDir, "reports"),
  };
}

function writeReport(cfg: CronPanelResolvedConfig, date: string, bullets: string[]): void {
  const dir = path.join(cfg.reportsDir, date);
  fs.mkdirSync(dir, { recursive: true });
  const body = ["---", `job: ${JOB}`, "ran: yes", "status: ok", "headline: test", "---", ""]
    .concat(bullets.map((b) => `- ${b}`))
    .join("\n");
  fs.writeFileSync(path.join(dir, `${JOB}.md`), `${body}\n`, "utf8");
}

/** `2026-08-10` + n days, without dragging in a date library. */
function day(offset: number): string {
  const base = Date.UTC(2026, 7, 10) + offset * 86_400_000;
  return new Date(base).toISOString().slice(0, 10);
}

afterEach(() => {
  while (tmpRoots.length > 0) {
    const dir = tmpRoots.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ingestBoard identity", () => {
  it("merges a counter-bumped bullet into ONE aging item and re-ingest is idempotent", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: Baileys #49 day 29 still unpatched"]);
    ingestBoard(cfg, JOB);
    writeReport(cfg, day(1), ["**FLAG:** Baileys #49 day 30 still unpatched"]);
    const board = ingestBoard(cfg, JOB);

    expect(board.items).toHaveLength(1);
    expect(board.items[0].kind).toBe("flag");
    expect(board.items[0].runs).toBe(2);
    // Newest phrasing wins.
    expect(board.items[0].text).toBe("Baileys #49 day 30 still unpatched");
    expect(board.items[0].firstSeen).toBe(day(0));
    expect(board.items[0].lastSeen).toBe(day(1));

    // Re-ingesting with no new report date changes nothing.
    const again = ingestBoard(cfg, JOB);
    expect(again.items).toHaveLength(1);
    expect(again.items[0].runs).toBe(2);
    expect(again.lastIngestedDate).toBe(day(1));
  });

  it("keeps a title-plus-body letter as two lines, not one flattened sentence", () => {
    const cfg = makeCfg();
    const dir = path.join(cfg.reportsDir, day(0));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${JOB}.md`),
      [
        "---",
        `job: ${JOB}`,
        "ran: yes",
        "status: ok",
        "headline: test",
        "---",
        "- ASK: Confirm Thursday at Dexeus",
        "  Two minutes in the portal. Tell me who it is for.",
        "",
      ].join("\n"),
      "utf8",
    );
    const board = ingestBoard(cfg, JOB);
    expect(board.items[0].kind).toBe("ask");
    expect(board.items[0].text).toBe(
      "Confirm Thursday at Dexeus\nTwo minutes in the portal. Tell me who it is for.",
    );
  });

  it("treats an unknown prefix as a note and keeps the whole line", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["Something odd: the fan spun up"]);
    const board = ingestBoard(cfg, JOB);
    expect(board.items[0].kind).toBe("note");
    expect(board.items[0].text).toBe("Something odd: the fan spun up");
  });

  // REGRESSION (2026-08-18). volatilityStrippedText originally guarded identifiers
  // by rewriting `#49` → `ID49ID` and restoring after the numeric sweep — but the
  // sweep ate the digits inside the sentinel first, so `#49` and `#50` both
  // flattened to "id id" and two unrelated issues MERGED into one board item.
  // That is the inverse of the failure the function exists to prevent, and the
  // worse direction: a wrongly-merged item silently hides a real issue behind
  // another one's text. Sentinels are now letter-encoded so the sweep cannot see
  // them. This test is the guard.
  it("keeps two different identifiers (#49 vs #50, CVE-A vs CVE-B) as DISTINCT items", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), [
      "FLAG: Baileys #49 still unpatched",
      "FLAG: Baileys #50 still unpatched",
      "CHANGED: CVE-2026-53359 pending 6.8.0-138",
      "CHANGED: CVE-2026-46331 pending 6.8.0-138",
    ]);
    const board = ingestBoard(cfg, JOB);

    expect(board.items).toHaveLength(4);
    expect(new Set(board.items.map((i) => i.id)).size).toBe(4);

    // ...while the INTENDED merge still works: same identifier, bumped counter.
    writeReport(cfg, day(1), ["FLAG: Baileys #49 day 31 still unpatched"]);
    const merged = ingestBoard(cfg, JOB);
    expect(merged.items).toHaveLength(4);
    expect(merged.items.find((i) => i.text.includes("#49"))?.runs).toBe(2);
    expect(merged.items.find((i) => i.text.includes("#50"))?.runs).toBe(1);
  });

  it("keeps the number of an issue that is written with a space after the #", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: Baileys # 49 still unpatched"]);
    const [known] = ingestBoard(cfg, JOB).items;
    dismissItem(cfg, JOB, known.id, "patched by hand");
    writeReport(cfg, day(1), ["FLAG: Baileys # 50 still unpatched"]);
    const board = ingestBoard(cfg, JOB);

    expect(board.items.map((i) => [i.text, i.status])).toEqual([
      ["Baileys # 49 still unpatched", "dismissed"],
      ["Baileys # 50 still unpatched", "open"],
    ]);

    // With or without the space, it is the same issue.
    writeReport(cfg, day(2), ["FLAG: Baileys #50 still unpatched"]);
    const merged = ingestBoard(cfg, JOB);
    expect(merged.items).toHaveLength(2);
    expect(merged.items[1].runs).toBe(2);
  });
});

describe("reworded recurrence (measured 2026-08-18: exact hashing merged 5 of 1317)", () => {
  it("merges the SAME issue across nights when the cron rewrites its prose", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), [
      "FLAG: root disk at 96% — 69 dist.bak-* build backups hold 132 GB against 37 GB free, with no rotation",
    ]);
    ingestBoard(cfg, JOB);
    writeReport(cfg, day(1), [
      "FLAG: stale build data is ~136 GB against 37 GB free, root disk at 96%, dist.bak-* backups still unrotated",
    ]);
    const board = ingestBoard(cfg, JOB);

    const open = board.items.filter((i) => i.status === "open");
    expect(open).toHaveLength(1);
    expect(open[0].runs).toBe(2);
    expect(open[0].firstSeen).toBe(day(0));
    expect(open[0].text).toContain("136 GB");
  });

  it("does NOT merge two different issues that merely share vocabulary", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), [
      "FLAG: Baileys #49 pin is exact and the vendored patch is keyed to that literal version",
      "FLAG: Baileys #50 is a separate advisory with its own upstream fix pending review",
    ]);
    const board = ingestBoard(cfg, JOB);
    expect(board.items.filter((i) => i.status === "open")).toHaveLength(2);
  });

  // The cross-kind rule is a FUZZY-path guard, not a global one, and the split is
  // deliberate. Byte-identical text under a new tag is one issue being
  // re-classified (a FLAG that de-escalates to CHANGED), so it merges and adopts
  // the new kind. Merely SIMILAR text under a different tag is not safe to fuse:
  // "flagging X" and "changed X" can be two different claims about one subject,
  // and approximate matching is not a good enough reason to lose one of them.
  it("never merges across kinds, by either identity tier", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), [
      "FLAG: the gateway restarted with no deploy and the cause is not established",
    ]);
    ingestBoard(cfg, JOB);
    // Byte-identical text, different tag. `kind` is part of stableItemId, so the
    // EXACT tier splits them too — the two tiers must not disagree, and a FLAG
    // asking the owner for something is not the same claim as a CHANGED telling him.
    writeReport(cfg, day(1), [
      "CHANGED: the gateway restarted with no deploy and the cause is not established",
    ]);
    const identical = ingestBoard(cfg, JOB);
    expect(identical.items).toHaveLength(2);
    expect(new Set(identical.items.map((i) => i.kind))).toEqual(new Set(["flag", "changed"]));

    // Reworded (not identical) under a different kind stays its own item.
    const cfg2 = makeCfg();
    writeReport(cfg2, day(0), [
      "FLAG: the gateway restarted with no deploy and the cause is not established",
    ]);
    ingestBoard(cfg2, JOB);
    writeReport(cfg2, day(1), [
      "CHANGED: the gateway restarted last night without any deploy, cause still unestablished",
    ]);
    const board = ingestBoard(cfg2, JOB);
    expect(board.items).toHaveLength(2);
  });

  it("keeps two bullets from the SAME report distinct even when near-identical", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), [
      "CHANGED: repriced glm-5.2 in config, output rose while input fell against the live catalog",
      "CHANGED: repriced deepseek-v4-flash in config, output rose while input fell against the live catalog",
    ]);
    const board = ingestBoard(cfg, JOB);
    expect(board.items).toHaveLength(2);
  });
});

describe("dismissal", () => {
  it("keeps a dismissed item dismissed when it recurs, and counts the recurrence", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["CHANGED: disk usage crossed 80%"]);
    const first = ingestBoard(cfg, JOB);
    const id = first.items[0].id;

    expect(() => dismissItem(cfg, JOB, id, "   ")).toThrow(/reason/i);
    dismissItem(cfg, JOB, id, "known, the NAS rsync runs Sundays");

    writeReport(cfg, day(1), ["CHANGED: disk usage crossed 82%"]);
    const board = ingestBoard(cfg, JOB);

    expect(board.items).toHaveLength(1);
    expect(board.items[0].status).toBe("dismissed");
    expect(board.items[0].recurrencesSinceDismissal).toBe(1);
    expect(board.items[0].dismissReason).toBe("known, the NAS rsync runs Sundays");
    expect(summarizeBoard(board).openCount).toBe(0);
    expect(summarizeBoard(board).dismissedCount).toBe(1);
  });

  it("replays the dismissal reason VERBATIM to the cron agent in the digest", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: ClawHub install count flat for a week"]);
    const first = ingestBoard(cfg, JOB);
    dismissItem(cfg, JOB, first.items[0].id, "installs are vanity, stop reporting them");

    const digest = boardDigest(cfg, JOB);
    expect(digest).toContain("DISMISSED BY OWNER");
    expect(digest).toContain("DO NOT RE-RAISE");
    expect(digest).toContain("installs are vanity, stop reporting them");
    expect(digest.length).toBeLessThan(2200);
  });
});

describe("read / compound contract", () => {
  it("archives acknowledged items that stop recurring and reopens the page as unread", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: gateway restart loop", "NOTE: weekly backup ran"]);
    ingestBoard(cfg, JOB);

    const read = markRead(cfg, JOB, true);
    expect(read.readAt).not.toBeNull();
    expect(read.items.every((i) => i.acknowledged === true)).toBe(true);
    expect(summarizeBoard(read).unread).toBe(false);
    expect(summarizeBoard(read).ackedCount).toBe(2);

    writeReport(cfg, day(1), ["FLAG: gateway restart loop"]);
    const board = ingestBoard(cfg, JOB);

    expect(board.readAt).toBeNull();
    expect(board.items.map((i) => i.text)).toEqual(["gateway restart loop"]);
    expect(board.items[0].acknowledged).toBe(false);
    expect(board.archived.map((i) => i.text)).toEqual(["weekly backup ran"]);
    expect(summarizeBoard(board).unread).toBe(true);
  });

  it("compounds while unread — nothing is retired without a read-ack", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: gateway restart loop", "NOTE: weekly backup ran"]);
    ingestBoard(cfg, JOB);
    writeReport(cfg, day(1), ["FLAG: gateway restart loop"]);
    const board = ingestBoard(cfg, JOB);
    expect(board.items).toHaveLength(2);
    expect(board.archived).toHaveLength(0);
  });

  it("retires only the ticked issue — an unticked sibling compounds even after a later ingest", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: gateway restart loop", "NOTE: weekly backup ran"]);
    const first = ingestBoard(cfg, JOB);
    const backup = first.items.find((i) => i.text === "weekly backup ran")!;
    acknowledgeItem(cfg, JOB, backup.id, true);

    writeReport(cfg, day(1), ["FLAG: gateway restart loop"]);
    const board = ingestBoard(cfg, JOB);
    expect(board.items.map((i) => i.text)).toEqual(["gateway restart loop"]);
    expect(board.archived.map((i) => i.text)).toEqual(["weekly backup ran"]);
    expect(board.items[0].acknowledged).not.toBe(true);
    expect(board.readAt).toBeNull();
  });
});

describe("auto-resolve by absence", () => {
  it("resolves an item after RESOLVE_AFTER_MISSED_RUNS missed dates and un-resolves it if it returns", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FAILED: nightly sync aborted", "NOTE: heartbeat"]);
    ingestBoard(cfg, JOB);

    for (let k = 1; k <= RESOLVE_AFTER_MISSED_RUNS; k++)
      writeReport(cfg, day(k), ["NOTE: heartbeat"]);
    const resolved = ingestBoard(cfg, JOB);
    const gone = resolved.items.find((i) => i.text === "nightly sync aborted");
    expect(gone?.status).toBe("resolved");
    expect(gone?.resolvedAt).toBeTruthy();
    expect(summarizeBoard(resolved).openCount).toBe(1);

    writeReport(cfg, day(RESOLVE_AFTER_MISSED_RUNS + 1), [
      "FAILED: nightly sync aborted",
      "NOTE: heartbeat",
    ]);
    const back = ingestBoard(cfg, JOB);
    const again = back.items.find((i) => i.text === "nightly sync aborted");
    expect(again?.status).toBe("open");
    expect(again?.resolvedAt).toBeUndefined();
    expect(again?.runs).toBe(2);
  });

  it("never auto-resolves a pinned or dismissed item", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: pin me", "FLAG: dismiss me", "NOTE: heartbeat"]);
    const first = ingestBoard(cfg, JOB);
    const pinned = first.items.find((i) => i.text === "pin me");
    const dismissed = first.items.find((i) => i.text === "dismiss me");
    pinItem(cfg, JOB, pinned!.id, true);
    dismissItem(cfg, JOB, dismissed!.id, "not interesting");

    for (let k = 1; k <= RESOLVE_AFTER_MISSED_RUNS; k++)
      writeReport(cfg, day(k), ["NOTE: heartbeat"]);
    const board = ingestBoard(cfg, JOB);
    expect(board.items.find((i) => i.text === "pin me")?.status).toBe("open");
    expect(board.items.find((i) => i.text === "dismiss me")?.status).toBe("dismissed");
  });

  it("keeps an unread FOUND open until it is ticked, then lets it leave the card", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FOUND: an upgrade worth picking", "NOTE: heartbeat"]);
    ingestBoard(cfg, JOB);

    for (let k = 1; k <= RESOLVE_AFTER_MISSED_RUNS; k++)
      writeReport(cfg, day(k), ["NOTE: heartbeat"]);
    const board = ingestBoard(cfg, JOB);
    const pick = board.items.find((i) => i.text === "an upgrade worth picking");
    expect(pick?.status).toBe("open");

    acknowledgeItem(cfg, JOB, pick!.id, true);
    writeReport(cfg, day(RESOLVE_AFTER_MISSED_RUNS + 1), ["NOTE: heartbeat"]);
    const after = ingestBoard(cfg, JOB);
    // Ticked and long absent: it leaves the card (resolved), like any read item.
    expect(after.items.find((i) => i.id === pick!.id)?.status).toBe("resolved");
    expect(summarizeBoard(after).openCount).toBe(1);
  });
});

describe("a report that is written in two goes", () => {
  const today = day(3);

  it("reaches the card although the card was opened between its first line and its end", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(1), ["FLAG: the disk of the archive is almost full"]);
    writeReport(cfg, today, []);
    expect(ingestBoard(cfg, JOB).lastIngestedDate).toBe(today);

    writeReport(cfg, today, ["FLAG: the certificate expires on Friday"]);
    expect(ingestBoard(cfg, JOB).items.map((i) => i.text)).toEqual([
      "the disk of the archive is almost full",
      "the certificate expires on Friday",
    ]);
  });

  it("changes nothing a person did to it on the same day, and is not counted twice", () => {
    const cfg = makeCfg();
    writeReport(cfg, today, ["WATCH: the queue of the printer is long", "FYI: two backups ran"]);
    const [queue, backups] = ingestBoard(cfg, JOB).items;
    acknowledgeItem(cfg, JOB, queue.id, true);
    dismissItem(cfg, JOB, backups.id, "that is always so");

    // The second run of the day repeats both and adds one.
    writeReport(cfg, today, [
      "WATCH: the queue of the printer is long",
      "FYI: two backups ran",
      "BROKE: the third backup failed",
    ]);
    const items = ingestBoard(cfg, JOB).items;
    expect(items.map((i) => [i.text, i.status, i.acknowledged === true, i.runs])).toEqual([
      ["the queue of the printer is long", "open", true, 1],
      ["two backups ran", "dismissed", false, 1],
      ["the third backup failed", "open", false, 1],
    ]);
    expect(items[1].recurrencesSinceDismissal).toBe(0);
  });

  it("retires nothing with its first line: a ticked item that it names again keeps its age", () => {
    const cfg = makeCfg();
    const now = new Date();
    const tonight = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((n) => String(n).padStart(2, "0"))
      .join("-");
    writeReport(cfg, day(0), ["WATCH: the queue of the printer is long"]);
    const [queue] = ingestBoard(cfg, JOB).items;
    acknowledgeItem(cfg, JOB, queue.id, true);
    writeReport(cfg, tonight, []);
    ingestBoard(cfg, JOB);
    writeReport(cfg, tonight, ["WATCH: the queue of the printer is long"]);
    // It came back, so it is unread again.
    expect(ingestBoard(cfg, JOB).items).toMatchObject([
      { id: queue.id, firstSeen: day(0), lastSeen: tonight, runs: 2, acknowledged: false },
    ]);
  });

  it("doubles nothing that the job tells in other words: what was dismissed stays dismissed", () => {
    const cfg = makeCfg();
    const others = "two other backups ran without an error tonight";
    const card = () => ingestBoard(cfg, JOB).items.map((i) => [i.status, i.text]);
    writeReport(cfg, day(2), [
      "FLAG: the backup of the photo archive failed, the cellar disk is full",
    ]);
    dismissItem(cfg, JOB, ingestBoard(cfg, JOB).items[0].id, "the new disk comes on Friday");
    const again = "backup of the photo archive failed again because the cellar disk is full";
    writeReport(cfg, today, [`FLAG: ${again}`]);
    expect(card()).toEqual([["dismissed", again]]);

    // A board from before this rule has no hash, so its last day is read once more.
    const { lastIngestedHash: _none, ...before } = readBoard(cfg, JOB);
    writeBoard(cfg, before);
    expect(card()).toEqual([["dismissed", again]]);

    writeReport(cfg, today, [`FLAG: ${again}`, `FYI: ${others}`]);
    expect(card()).toEqual([
      ["dismissed", again],
      ["open", others],
    ]);

    // Started once more by hand on the same day, the job writes everything anew.
    const third = "the photo archive backup failed, because the disk in the cellar is full";
    writeReport(cfg, today, [`FLAG: ${third}`, `FYI: ${others}`]);
    expect(card()).toEqual([
      ["dismissed", third],
      ["open", others],
    ]);
  });

  it("keeps a line it repeats apart from a new one that reads much like it", () => {
    const cfg = makeCfg();
    const photos = "the backup of the photo archive failed, the cellar disk is full";
    const music = "the backup of the music archive failed, the cellar disk is full";
    writeReport(cfg, today, [`FLAG: ${photos}`]);
    ingestBoard(cfg, JOB);
    writeReport(cfg, today, [`FLAG: ${music}`, `FLAG: ${photos}`]);
    expect(ingestBoard(cfg, JOB).items.map((i) => i.text)).toEqual([photos, music]);
  });

  it("is read again too on a board from before this rule", () => {
    const cfg = makeCfg();
    writeReport(cfg, today, []);
    const { lastIngestedHash: _none, ...before } = ingestBoard(cfg, JOB);
    writeBoard(cfg, before);
    writeReport(cfg, today, ["FLAG: the certificate expires on Friday"]);
    expect(ingestBoard(cfg, JOB).items).toHaveLength(1);
  });
});

describe("two findings that read much alike", () => {
  const photos = "the backup of the photo archive failed, the cellar disk is full";
  const music = "the backup of the music archive failed, the cellar disk is full";
  let cfg: CronPanelResolvedConfig;
  const night = (n: number, ...lines: string[]) => {
    writeReport(
      cfg,
      day(n),
      lines.map((line) => `FLAG: ${line}`),
    );
    return ingestBoard(cfg, JOB).items;
  };
  const card = (items: ReturnType<typeof night>) => items.map((i) => [i.status, i.text]);

  beforeEach(() => {
    cfg = makeCfg();
  });

  it("are two lines when one report has both, although the second had taken the place of the first", () => {
    night(1, photos);
    expect(card(night(2, music))).toEqual([["open", music]]);
    const both = night(3, photos, music);
    expect(card(both)).toEqual([
      ["open", music],
      ["open", photos],
    ]);
    expect(new Set(both.map((i) => i.id)).size).toBe(2);
  });

  it("the one that was dismissed does not hide the other", () => {
    night(1, photos);
    dismissItem(cfg, JOB, night(2, music)[0].id, "the music is on a second disk as well");
    const both = night(3, photos, music);
    expect(card(both)).toEqual([
      ["dismissed", music],
      ["open", photos],
    ]);
    dismissItem(cfg, JOB, both[1].id, "a new disk comes on Friday");
    expect(card(night(4, music, photos))).toEqual([
      ["dismissed", music],
      ["dismissed", photos],
    ]);
  });

  // An item's id leaves out most numbers. Here one of them is the name, and others stand beside it.
  const invoice = (no: number, days: number) =>
    `invoice ${no} is not paid for ${days} days, the customer gives no answer`;

  it.each<[string, (no: number, count: number) => string]>([
    ["and one says how long", invoice],
    ["and one says how many", (no, count) => `server ${no} has ${count} jobs waiting`],
    ["and one is in every line", (no) => `server ${no} gives no answer on port 443`],
    ["before the word runs", (no, count) => `server ${no} runs at ${count} percent load`],
    ["with a unit", (no, count) => `the ${no} GB disk has ${count} bad sectors`],
    ["in an address with a port", (no) => `192.0.2.${no}:80 gives no answer`],
    ["and one is a time", (no, count) => `server ${no} was started again at 04:${count}`],
    [
      "in another alphabet",
      (no, count) => `ο διακομιστής ${no} δεν απαντά εδώ και ${count} ημέρες`,
    ],
  ])("are two lines when only a number tells them apart, %s", (_how, line) => {
    const both = night(1, line(12, 40), line(14, 30));
    expect(card(both)).toEqual([
      ["open", line(12, 40)],
      ["open", line(14, 30)],
    ]);
    dismissItem(cfg, JOB, both[0].id, "it is known");
    expect(card(night(2, line(14, 31), line(12, 45)))).toEqual([
      ["dismissed", line(12, 45)],
      ["open", line(14, 31)],
    ]);
    // The dismissed one is settled and gone, and a new one has come.
    expect(card(night(3, line(14, 32), line(19, 17)))).toEqual([
      ["dismissed", line(12, 45)],
      ["open", line(14, 32)],
      ["open", line(19, 17)],
    ]);
  });

  // The dismissed one and the new one share a number that the third line has not: by the numbers alone they could be one.
  it.each<[string, (no: number, second: number) => string, number, number]>([
    ["port", (no, port) => `server ${no} gives no answer on port ${port}`, 443, 22],
    ["year", (no, year) => `letter ${no} of ${year} has no answer yet`, 2026, 2025],
    ["count", (no, n) => `server ${no} has ${n} failed service${n === 1 ? "" : "s"}`, 3, 1],
  ])("a new one is shown, although it has the %s of a dismissed one", (_, line, same, other) => {
    const both = night(1, line(12, same), line(14, other));
    dismissItem(cfg, JOB, both[0].id, "it is known");
    expect(card(night(2, line(14, other), line(19, same)))).toEqual([
      ["dismissed", line(12, same)],
      ["open", line(14, other)],
      ["open", line(19, same)],
    ]);
  });

  it("stay what they are when the number that changed stands in each of them", () => {
    const line = (build: number, no: number) => `build ${build} has failed on server ${no}`;
    const [first] = night(1, line(812, 2), line(812, 3));
    dismissItem(cfg, JOB, first.id, "it is only for tests");
    expect(card(night(2, line(813, 2), line(813, 3)))).toEqual([
      ["dismissed", line(813, 2)],
      ["open", line(813, 3)],
    ]);
  });

  it.each<[string, (no: number) => string, (no: number) => string]>([
    [
      "the 2 TB disk",
      (no) => `the ${no} TB disk in the cellar has bad sectors, order a new one`,
      (no) => `order a new one for your ${no} TB disk in the cellar, it has bad sectors`,
    ],
    [
      "sensor 2",
      (no) => `sensor ${no} in the garden sends no values, the battery is empty`,
      (no) => `the battery is empty, so sensor no. ${no} in the garden sends no values`,
    ],
  ])("one with a short number is known again in other words: %s", (_name, first, later) => {
    dismissItem(cfg, JOB, night(1, first(2), first(4))[0].id, "it is known");
    expect(card(night(2, later(4), later(2)))).toEqual([
      ["dismissed", later(2)],
      ["open", later(4)],
    ]);
  });

  it("are told apart by their number in other words too", () => {
    const later = (no: number, days: number) =>
      `invoice ${no} is still not paid after ${days} days, the customer gives no answer`;
    const [first] = night(1, invoice(2041, 30), invoice(2044, 12));
    dismissItem(cfg, JOB, first.id, "the customer pays in January");
    expect(card(night(2, later(2044, 13), later(2050, 2)))).toEqual([
      ["dismissed", invoice(2041, 30)],
      ["open", later(2044, 13)],
      ["open", later(2050, 2)],
    ]);
    expect(card(night(3, later(2050, 3), later(2041, 32)))).toEqual([
      ["dismissed", later(2041, 32)],
      ["open", later(2044, 13)],
      ["open", later(2050, 3)],
    ]);
  });

  it("are told apart by the right number, although the count of one is the name of the other", () => {
    const lost = (no: number, count: number) =>
      `camera ${no} of the garden has lost ${count} pictures this week`;
    const later = (no: number, count: number) =>
      `${count} pictures of this week are lost, all from camera ${no} of the garden`;
    dismissItem(cfg, JOB, night(1, lost(2, 3), lost(3, 2))[0].id, "it is only for tests");
    for (const [n, line] of [lost, later].entries()) {
      expect(card(night(2 + n, line(3, 2), line(2, 4 + n)))).toEqual([
        ["dismissed", line(2, 4 + n)],
        ["open", line(3, 2)],
      ]);
    }
  });

  it("a new one does not take the place of one that nobody has read yet", () => {
    night(1, invoice(2041, 30), invoice(2044, 12));
    expect(card(night(2, invoice(2044, 13), invoice(2050, 1)))).toEqual([
      ["open", invoice(2041, 30)],
      ["open", invoice(2044, 13)],
      ["open", invoice(2050, 1)],
    ]);
  });

  const hotel = (date: string) => `no hotel is booked for the night of ${date}`;
  const payment = (amount: string) => `a payment of ${amount} was refused`;

  it.each([
    ["a date", hotel("2026-09-14"), hotel("2026-09-16"), hotel("2026-09-20")],
    ["an amount", payment("49 €"), payment("120 €"), payment("75 €")],
  ])("are two lines when only %s tells them apart", (_what, first, last, later) => {
    const both = night(1, first, last);
    dismissItem(cfg, JOB, both.find((i) => i.text === last)?.id ?? "", "a friend has a bed for me");
    expect(card(night(2, first, last))).toEqual([
      ["open", first],
      ["dismissed", last],
    ]);
    expect(card(night(3, first, later))).toEqual([
      ["open", first],
      ["dismissed", last],
      ["open", later],
    ]);
  });

  it.each<[string, (days: number) => string, (days: number) => string, string]>([
    [
      "Greek",
      (days) => `ο διακομιστής δεν απαντά εδώ και ${days} ημέρες`,
      (days) => `εδώ και ${days} ημέρες ο διακομιστής δεν απαντά ακόμα`,
      "το πιστοποιητικό λήγει την Παρασκευή",
    ],
    [
      "Chinese",
      (days) => `邮件服务器已有${days}天没有响应`,
      (days) => `${days}天以来邮件服务器一直没有响应`,
      "网站证书星期五到期",
    ],
  ])("are read in a language without the letters a to z too: %s", (_name, mail, again, site) => {
    const both = night(1, mail(3), site);
    expect(card(both)).toEqual([
      ["open", mail(3)],
      ["open", site],
    ]);
    dismissItem(cfg, JOB, both[0].id, "it is known");
    expect(card(night(2, site, mail(4)))).toEqual([
      ["dismissed", mail(4)],
      ["open", site],
    ]);
    expect(card(night(3, again(5), site))).toEqual([
      ["dismissed", again(5)],
      ["open", site],
    ]);
  });

  it("are not taken for one because both name the same program in another alphabet", () => {
    const [update, full] = ["Docker Desktop 有新版本", "Docker Desktop 磁盘已满"];
    dismissItem(cfg, JOB, night(1, update)[0].id, "I wait for the next one");
    expect(card(night(2, full))).toEqual([
      ["dismissed", update],
      ["open", full],
    ]);
  });

  it("CONTROL: a single one whose number moves stays dismissed", () => {
    const disk = (percent: number) => `the disk of the test server is ${percent} percent full`;
    dismissItem(cfg, JOB, night(1, disk(80))[0].id, "a new disk is ordered");
    expect(card(night(2, disk(82)))).toEqual([["dismissed", disk(82)]]);
  });

  it("CONTROL: one that only counts something goes on with its item after a night that had it twice", () => {
    const copied = (files: number) => `the backup copied ${files} files`;
    night(1, copied(84));
    night(2, copied(91), copied(77)); // it ran twice
    const { length } = night(3, copied(88)); // one line too many is no harm, one more every night is
    expect([95, 83, 99].map((files, n) => night(4 + n, copied(files)).length)).toEqual([
      length,
      length,
      length,
    ]);
  });

  it("CONTROL: two that differ only in the time stay dismissed when it moves", () => {
    const down = (time: string) => `the line was down at ${time}`;
    for (const { id } of night(1, down("02:13:07"), down("04:55:40"))) {
      dismissItem(cfg, JOB, id, "it is known");
    }
    const again = night(2, down("01:20:00"), down("05:10:09"));
    expect(again.map((i) => i.status)).not.toContain("open");
  });

  it("CONTROL: are one line when a report says a thing twice", () => {
    expect(card(night(1, photos, photos, `${photos}.`))).toEqual([["open", `${photos}.`]]);
  });

  it("a new one, told first, does not take the place of the known one that comes in other words", () => {
    dismissItem(cfg, JOB, night(1, photos)[0].id, "a new disk comes on Friday");
    const again = "the photo archive backup failed, because the disk in the cellar is full";
    expect(card(night(1, music, again))).toEqual([
      ["dismissed", again],
      ["open", music],
    ]);
  });
});

describe("a ticked finding that the job no longer reports", () => {
  const PRINTER = "WATCH: the queue of the printer is long";
  const DISK = "WATCH: the disk of the archive is almost full";
  let cfg: CronPanelResolvedConfig;
  let printer: string;

  /** Nine o'clock on that day: the job has written its report in the night, and the person opens the card. */
  const morning = (n: number, bullets?: string[]) => {
    vi.setSystemTime(new Date(2026, 7, 10 + n, 9));
    if (bullets) {
      writeReport(cfg, day(n), bullets);
    }
    return ingestBoard(cfg, JOB).items.map((i) => [i.text, i.acknowledged === true]);
  };
  const printerLine = ["the queue of the printer is long", true];
  const diskLine = ["the disk of the archive is almost full", false];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cfg = makeCfg();
    morning(0, [PRINTER, DISK]);
    printer = readBoard(cfg, JOB).items[0].id;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([false, true])("leaves the card once that day is over (pinned: %s)", (pinned) => {
    acknowledgeItem(cfg, JOB, printer, true);
    pinItem(cfg, JOB, printer, pinned);
    expect(morning(1, [DISK])).toEqual([printerLine, diskLine]); // today's report may still be written over
    expect(morning(2, [DISK])).toEqual([diskLine]);
    expect(readBoard(cfg, JOB).archived.map((i) => i.id)).toEqual([printer]);
  });

  it("leaves it without a new report too, and stays when the next report names it", () => {
    acknowledgeItem(cfg, JOB, printer, true);
    morning(1, [DISK]);
    expect(morning(2)).toEqual([diskLine]);

    morning(3, [PRINTER, DISK]);
    const again = readBoard(cfg, JOB).items.find((i) => i.text === printerLine[0]);
    acknowledgeItem(cfg, JOB, again?.id ?? "", true);
    morning(4, [DISK]);
    expect(morning(5, [PRINTER, DISK])).toEqual([diskLine, [printerLine[0], false]]);
  });

  it("is not taken away in the moment it is ticked", () => {
    morning(1, [DISK]);
    expect(morning(2)).toHaveLength(2);
    acknowledgeItem(cfg, JOB, printer, true);
    expect(morning(2)).toEqual([printerLine, diskLine]);
    morning(3, [DISK]);
    expect(morning(4)).toEqual([diskLine]);
  });
});

describe("a report in a folder with an impossible date", () => {
  it("is left out, and the reports of the following nights reach the card", () => {
    for (const wrong of ["2062-12-22", "2026-13-01", "2026-02-30"]) {
      const cfg = makeCfg();
      writeReport(cfg, day(0), ["CHANGED: the index was rebuilt"]);
      writeReport(cfg, wrong, ["CHANGED: a line of the wrong folder"]);
      ingestBoard(cfg, JOB);
      writeReport(cfg, day(1), ["BROKE: the backup of the photos failed"]);
      expect(
        ingestBoard(cfg, JOB).items.map((i) => i.text),
        wrong,
      ).toEqual(["the index was rebuilt", "the backup of the photos failed"]);
    }
  });

  it("a board that took such a day for its last one goes on after the last real day", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["CHANGED: the index was rebuilt"]);
    writeReport(cfg, day(1), ["CHANGED: the index was rebuilt"]);
    writeBoard(cfg, { ...ingestBoard(cfg, JOB), lastIngestedDate: "2062-12-22" });

    writeReport(cfg, day(2), ["BROKE: the backup of the photos failed"]);
    const board = ingestBoard(cfg, JOB);
    expect(board.lastIngestedDate).toBe(day(2));
    expect(board.items.map((i) => [i.text, i.runs])).toEqual([
      ["the index was rebuilt", 2],
      ["the backup of the photos failed", 1],
    ]);
  });
});

describe("a board file that cannot be read", () => {
  /** A board with one dismissal, whose file lost its last brace. */
  function damaged(): CronPanelResolvedConfig {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: the old printer has no driver"]);
    const [item] = ingestBoard(cfg, JOB).items;
    dismissItem(cfg, JOB, item.id, "we sold that printer");
    const text = fs.readFileSync(boardPath(cfg, JOB), "utf8").trimEnd();
    fs.writeFileSync(boardPath(cfg, JOB), text.slice(0, -1));
    return cfg;
  }

  it("is put aside when it is damaged, and the card says where, until the copy is gone", () => {
    const cfg = damaged();
    expect(ingestBoard(cfg, JOB).items.map((i) => i.status)).toEqual(["open"]);

    const { damagedCopy } = readBoard(cfg, JOB);
    expect(damagedCopy).toMatch(/^test-cron\.json\.damaged-\d{4}-\d{2}-\d{2}T/);
    const copy = path.join(boardDir(cfg), damagedCopy!);
    expect(fs.readFileSync(copy, "utf8")).toContain("we sold that printer");

    fs.rmSync(copy);
    expect(readBoard(cfg, JOB).damagedCopy).toBeUndefined();
  });

  it("is not taken for an empty board when the disk refuses it, so nothing is written over it", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["FLAG: the old printer has no driver"]);
    // A folder in the place of the file: reading fails with another error than "not there".
    fs.mkdirSync(boardPath(cfg, JOB), { recursive: true });
    expect(() => readBoard(cfg, JOB)).toThrow(/EISDIR/);
    expect(() => ingestBoard(cfg, JOB)).toThrow(/EISDIR/);
    expect(fs.readdirSync(boardDir(cfg))).toEqual([`${JOB}.json`]);
  });
});

describe("ordering and robustness", () => {
  it("reorders listed ids first and keeps the rest in relative order", () => {
    const cfg = makeCfg();
    writeReport(cfg, day(0), ["NOTE: a", "NOTE: b", "NOTE: c"]);
    const first = ingestBoard(cfg, JOB);
    const byText = new Map(first.items.map((i) => [i.text, i.id] as const));

    const board = reorderItems(cfg, JOB, [byText.get("c")!, byText.get("a")!]);
    expect(sortBoardItems(board.items).map((i) => i.text)).toEqual(["c", "a", "b"]);

    const withPin = pinItem(cfg, JOB, byText.get("b")!, true);
    expect(sortBoardItems(withPin.items)[0].text).toBe("b");
  });

  it("falls back to an empty board when the file is missing or corrupt", () => {
    const cfg = makeCfg();
    expect(readBoard(cfg, JOB)).toEqual({
      jobId: JOB,
      readAt: null,
      lastIngestedDate: null,
      items: [],
      archived: [],
    });
    fs.mkdirSync(boardDir(cfg), { recursive: true });
    fs.writeFileSync(boardPath(cfg, JOB), "{ not json", "utf8");
    expect(readBoard(cfg, JOB).items).toEqual([]);
  });

  it("never writes outside the board directory for a hostile job id", () => {
    const cfg = makeCfg();
    const p = boardPath(cfg, "../../escape");
    expect(path.dirname(p)).toBe(boardDir(cfg));
  });

  it("keeps the plain file name for ids that are safe as they are", () => {
    const cfg = makeCfg();
    for (const id of ["life-butler", "a_b.c", "3f0c2a1e-7d5b-4b7e-9d53-0c8a5b1f2e44"]) {
      expect(path.basename(boardPath(cfg, id))).toBe(`${id}.json`);
    }
  });

  it("gives ids that differ only in unsafe characters a board each", () => {
    const cfg = makeCfg();
    const ids = ["mail check", "mail_check", "mail/check", "mail  check"];
    for (const id of ids) {
      writeBoard(cfg, { ...readBoard(cfg, id), readAt: `read by ${id}` });
    }
    expect(ids.map((id) => readBoard(cfg, id).readAt)).toEqual(ids.map((id) => `read by ${id}`));
  });

  it("still finds a board saved under the shared name, for the id that saved it", () => {
    const cfg = makeCfg();
    fs.mkdirSync(boardDir(cfg), { recursive: true });
    fs.writeFileSync(
      path.join(boardDir(cfg), "mail_check.json"),
      JSON.stringify({ jobId: "mail check", readAt: "2026-08-10", items: [], archived: [] }),
    );
    expect(readBoard(cfg, "mail check").readAt).toBe("2026-08-10");
    expect(readBoard(cfg, "mail/check").readAt).toBeNull();
  });
});
