import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createZenBridge } from "./zen-bridge.mjs";

async function listen(t, handler) {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  await once(server, "listening");
  return server.address().port;
}

test(
  "paired topic edits forward only exact bounded operations from an authorized owner",
  { timeout: 10_000 },
  async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zen-topics-bridge-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const deskFile = path.join(tmp, "desk.json");
    const settingsFile = path.join(tmp, "settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify({ accounts: { work: {}, personal: {} } }));
    fs.writeFileSync(
      deskFile,
      JSON.stringify({
        choices: {
          "areas:book": JSON.stringify({
            on: true,
            areas: [{ id: "orbis" }],
            roots: { orbis: "agent:main:tinker:fixture-root" },
          }),
        },
      }),
    );
    const seen = [];
    const zenPort = await listen(t, async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      seen.push({ url: req.url, key: req.headers["x-zen-internal"], body });
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(body.revision === "b".repeat(64) ? { ok: false } : { ok: true }));
    });
    let owner = true;
    const bridge = createZenBridge({
      deskFile,
      settingsFile,
      zenPort,
      isOwner: () => owner,
      readRecords: async () => ({
        panel: [],
        suppression: [],
        panelLive: true,
        isCurrent: () => true,
      }),
    });
    const port = await listen(t, (req, res) => bridge.handle(req, res));
    const origin = `http://127.0.0.1:${port}`;
    const post = async (input, headers = {}) => {
      const response = await fetch(`${origin}/api/zen-worlds`, {
        method: "POST",
        signal: AbortSignal.timeout(3_000),
        headers: {
          Origin: origin,
          "X-Tinker-Action": "zen-worlds",
          "Content-Type": "application/json",
          ...headers,
        },
        body: typeof input === "string" ? input : JSON.stringify(input),
      });
      await response.json();
      return response.status;
    };
    const acct = "work";
    const revision = "a".repeat(64);
    const id = "room-source";
    const target = "room-destination";
    const ids = ["work:a", "work:b"];
    const base = { act: "topicEdit", acct, revision, id };
    const merge = { ...base, op: "merge", target };
    const split = { ...base, id: "unplaced", op: "split", ids, name: "Fixture <a> 😀" };
    const move = { ...base, id: "unplaced", op: "move", target, ids };
    const exclude = { ...base, op: "exclude", ids };
    const undo = { act: "undoTopic", acct, id: "f".repeat(32), revision };
    owner = false;
    assert.equal(await post(merge), 403);
    owner = true;
    assert.equal(await post(merge, { Origin: "http://wrong.test" }), 403);
    assert.equal(await post(merge, { "X-Tinker-Seat": "guest" }), 403);
    assert.equal(await post({ ...merge, acct: "personal" }), 403);
    for (const invalid of [
      { ...merge, acct: undefined },
      { ...merge, scope: {} },
      { ...merge, project: target },
      { ...merge, revision: "a".repeat(63) },
      { ...merge, id: "Bad-ID" },
      { ...merge, id: "a".repeat(81) },
      { ...merge, id: "unplaced" },
      { ...merge, ids },
      { ...merge, target: "unplaced" },
      { ...merge, target: id },
      { ...merge, target: `${target}\n` },
      { ...merge, op: "rename" },
      { ...split, ids: [] },
      { ...split, ids: "work:a" },
      { ...split, ids: ["work:a", "work:a"] },
      { ...split, ids: ["work:a\n"] },
      { ...split, ids: Array.from({ length: 101 }, (_, i) => `work:${i}`) },
      { ...split, name: "😀".repeat(81) },
      { ...split, name: "" },
      { ...split, name: 7 },
      { ...split, name: "two\nlines" },
      { ...split, name: String.fromCodePoint(0x202e) },
      { ...split, name: String.fromCharCode(0xd800) },
      { ...move, target: undefined },
      { ...exclude, target },
      { ...exclude, id: "unplaced" },
      { ...undo, name: "untrusted" },
      { ...undo, id: "wrong-nonce" },
      { ...undo, revision: undefined },
    ])
      assert.equal(await post(invalid), 400);
    const body = JSON.stringify(merge);
    const padding = " ".repeat(20 * 1024 - Buffer.byteLength(body));
    assert.equal(await post(`${body}${padding} `), 413);
    assert.equal(seen.length, 0);
    assert.equal(await post(`${body}${padding}`), 200);
    for (const edit of [split, move, exclude, undo]) assert.equal(await post(edit), 200);
    const stale = { ...undo, revision: "b".repeat(64) };
    assert.equal(await post(stale), 409);
    assert.deepEqual(
      seen,
      [merge, split, move, exclude, undo, stale].map((input) => ({
        url: "/api/worlds?worlds=1",
        key: "worlds-v1",
        body: {
          ...input,
          scope: { user: "owner", area: "orbis", accounts: [acct], panel: [], panelLive: true },
        },
      })),
    );
  },
);
