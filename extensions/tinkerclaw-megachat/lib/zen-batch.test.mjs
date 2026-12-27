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
  "paired bridge accepts only bounded batch fields from a same-origin owner",
  { timeout: 10_000 },
  async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zen-batch-bridge-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const settingsFile = path.join(tmp, "settings.json");
    const deskFile = path.join(tmp, "desk.json");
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
      seen.push({ url: req.url, key: req.headers["x-zen-internal"], body: JSON.parse(raw) });
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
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
    const batch = {
      act: "batchMove",
      acct: "work",
      id: "cluster-example",
      revision: "a".repeat(64),
      ids: ["work:a", "work:b"],
      project: "pallet-scan",
    };
    const undo = { act: "undoBatch", acct: "work", id: "fixture-nonce" };
    owner = false;
    assert.equal(await post(batch), 403);
    owner = true;
    assert.equal(await post(batch, { Origin: "http://wrong.test" }), 403);
    assert.equal(await post(batch, { "X-Tinker-Seat": "guest" }), 403);
    assert.equal(await post({ ...batch, acct: "personal" }), 403);
    for (const fields of [
      { acct: undefined },
      { scope: {} },
      { label: "untrusted" },
      { ids: [] },
      { ids: "work:a" },
      { ids: ["work:a", "work:a"] },
      { ids: ["work:a\n"] },
      { ids: Array.from({ length: 101 }, (_, i) => `work:${i}`) },
      { project: null },
      { project: undefined },
      { revision: "short" },
      { id: "cluster:wrong" },
    ]) {
      assert.equal(await post({ ...batch, ...fields }), 400);
    }
    assert.equal(await post({ ...undo, ids: batch.ids }), 400);
    const body = JSON.stringify(batch);
    const padding = " ".repeat(20 * 1024 - Buffer.byteLength(body));
    assert.equal(await post(`${body}${padding} `), 413);
    assert.equal(seen.length, 0);
    assert.equal(await post(`${body}${padding}`), 200);
    assert.equal(await post(undo), 200);
    assert.deepEqual(
      seen,
      [batch, undo].map((input) => ({
        url: "/api/worlds?worlds=1",
        key: "worlds-v1",
        body: {
          ...input,
          scope: { user: "owner", area: "orbis", accounts: ["work"], panel: [], panelLive: true },
        },
      })),
    );
  },
);
