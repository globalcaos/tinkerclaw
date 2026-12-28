import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compactBrief,
  loadAreas,
  makeBriefSource,
  MAX_BRIEF_CHARS,
  resolveTicket,
  spoken,
} from "../lib/brief.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fx = (n) => JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", n), "utf8"));
const NOW = 1000000600000; // ten minutes after the newest ticket
const input = () => ({
  title: "Synthetic",
  list: fx("list.json"),
  cards: fx("cards.json"),
  needs: fx("needs.json"),
});

test("the brief lists working workers first, drops idle asleep ones, keeps parked ones", () => {
  const b = compactBrief(input(), NOW);
  assert.deepEqual(
    b.tickets.map((t) => [t.title, t.state]),
    [
      ["Voice page", "working"],
      ["Forest trees", "open"],
      ["Parked builder", "asleep"],
    ],
  );
  assert.equal(b.tickets[0].last, "Running in Voice page");
  assert.equal(b.tickets[2].last, "the Monday release");
  assert.equal(b.tickets[0].age, "10 min ago");
});

test("the brief text names decisions, workers and open cards, and never the raw prompt", () => {
  const { text } = compactBrief(input(), NOW);
  assert.match(text, /^Mega-chat: Synthetic\./);
  assert.match(
    text,
    /Decisions waiting for him \(1\):\n- Which colour for the roofs: Two looks are ready\. \(worker: Forest trees\)/,
  );
  assert.match(text, /Workers \(1 working, 1 open, 2 asleep\):/);
  assert.match(
    text,
    /- \[working\] Voice page \(key tk000001, 10 min ago\): Running in Voice page/,
  );
  assert.match(text, /- Builder \[parked\] parked: Build the mill, waits for the Monday release/);
  assert.doesNotMatch(text, /Finished card/);
  assert.doesNotMatch(text, /untrusted metadata/);
  assert.doesNotMatch(text, /🎙️|🌲/);
});

test("the brief is deterministic, and its version follows its content", () => {
  const a = compactBrief(input(), NOW);
  const b = compactBrief(input(), NOW);
  assert.equal(a.version, b.version);
  assert.equal(a.text, b.text);
  const changed = input();
  changed.needs.open = [];
  assert.notEqual(compactBrief(changed, NOW).version, a.version);
});

test("a huge area still fits in 3,000 characters and says what it left out", () => {
  const list = fx("list.json");
  list.tickets = Array.from({ length: 300 }, (_, i) => ({
    key: `agent:main:tinker:big${String(i).padStart(5, "0")}`,
    title: `Worker number ${i} with a fairly long descriptive title`,
    tab: "open",
    busy: i % 3 === 0,
    lastActivityAt: NOW - i * 1000,
  }));
  const b = compactBrief({ ...input(), list }, NOW);
  assert.ok(b.text.length <= MAX_BRIEF_CHARS, `${b.text.length}`);
  assert.match(b.text, /more not shown/);
  assert.ok(b.tickets.length <= 40);
  assert.ok(b.vocab.length <= 400);
});

test("the vocabulary carries the area, worker titles and the hard words", () => {
  const { vocab } = compactBrief(input(), NOW);
  for (const w of ["Scene", "TinkerClaw", "Synthetic", "Voice page", "Forest trees"])
    assert.ok(vocab.includes(w), w);
});

test("a ticket resolves by full key, short key or title, and nothing outside the brief", () => {
  const b = compactBrief(input(), NOW);
  assert.equal(resolveTicket(b, "agent:main:tinker:tk000002")?.title, "Forest trees");
  assert.equal(resolveTicket(b, "tk000002")?.title, "Forest trees");
  assert.equal(resolveTicket(b, "tinker:tk000002")?.title, "Forest trees");
  assert.equal(resolveTicket(b, "forest trees")?.key, "agent:main:tinker:tk000002");
  assert.equal(resolveTicket(b, "Forest")?.key, "agent:main:tinker:tk000002");
  assert.equal(resolveTicket(b, "tk000003"), null, "asleep and idle: not in the brief");
  assert.equal(resolveTicket(b, "agent:main:tinker:elsewhere"), null);
  assert.equal(resolveTicket(b, ""), null);
});

test("spoken titles lose their emoji", () => {
  assert.equal(spoken("🎙️ Meta voice  model"), "Meta voice model");
});

test("the source runs the three read calls, caches 60 s and serves a stale brief while it refreshes", async () => {
  const calls = [];
  let clock = NOW;
  const run = async (args, root) => {
    calls.push([args.join(" "), root]);
    const name = {
      "list --json": "list.json",
      "card list --json": "cards.json",
      "need list --json": "needs.json",
    }[args.join(" ")];
    return {
      code: 0,
      stdout: fs.readFileSync(path.join(HERE, "fixtures", name), "utf8"),
      stderr: "",
    };
  };
  const src = makeBriefSource({ run, now: () => clock, titleOf: () => "Synthetic" });
  const first = await src.get("agent:main:tinker:root0001");
  assert.deepEqual(calls.map((c) => c[0]).sort(), [
    "card list --json",
    "list --json",
    "need list --json",
  ]);
  assert.ok(calls.every((c) => c[1] === "agent:main:tinker:root0001"));
  await src.get("agent:main:tinker:root0001");
  assert.equal(calls.length, 3, "cached");
  clock += 61_000;
  const stale = await src.get("agent:main:tinker:root0001");
  assert.equal(stale, first, "stale brief served at once");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 6, "one refresh behind it");
});

test("a failing list call is an error, a failing card call is an empty section", async () => {
  const bad = makeBriefSource({
    run: async () => ({ code: 3, stdout: "", stderr: "gateway down" }),
  });
  await assert.rejects(
    bad.get("agent:main:tinker:x"),
    /ticket list failed \(exit 3\): gateway down/,
  );
  const partial = makeBriefSource({
    run: async (args) =>
      args[0] === "list"
        ? {
            code: 0,
            stdout: fs.readFileSync(path.join(HERE, "fixtures", "list.json"), "utf8"),
            stderr: "",
          }
        : { code: 1, stdout: "", stderr: "" },
  });
  const b = await partial.get("agent:main:tinker:x");
  assert.match(b.text, /Cards with open steps: none\./);
});

test("areas come from the desk's area book through the CLI's own readBook and rootsOf", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "lv-areas-"));
  const desk = path.join(dir, "desk.json");
  fs.writeFileSync(
    desk,
    JSON.stringify({
      choices: {
        "areas:book": JSON.stringify({
          on: true,
          areas: [
            { id: "main", name: "Main" },
            { id: "tc", name: "TinkerClaw" },
          ],
          roots: { tc: "agent:main:tinker:root0001" },
        }),
      },
    }),
  );
  try {
    const areas = await loadAreas({ desk, cli: path.join(HERE, "fake-cli.mjs") });
    assert.deepEqual(areas, [
      { area: "tc", title: "TinkerClaw", root: "agent:main:tinker:root0001" },
    ]);
    assert.deepEqual(
      await loadAreas({
        desk: path.join(dir, "missing.json"),
        cli: path.join(HERE, "fake-cli.mjs"),
      }),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
