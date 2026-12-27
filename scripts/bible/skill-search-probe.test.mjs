import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { checkSkillSearch } from "./skill-search-probe.mjs";

for (const [probe, params] of [
  ["default", { query: "probe-self-test" }],
  ["one", { query: "test", k: 1 }],
]) {
  test(`${probe} sends the original live query once and checks the response`, async () => {
    const calls = [];
    const gateway = {
      async call(...args) {
        calls.push(args);
        return { ok: true, skills: [{ skillId: "example" }] };
      },
    };
    assert.equal(await checkSkillSearch(gateway, probe), 1);
    assert.deepEqual(calls, [["fork.skill.search", params, 28_000]]);
  });
}

test("an empty library can answer successfully", async () => {
  assert.equal(await checkSkillSearch({ call: async () => ({ ok: true, skills: [] }) }, "one"), 0);
});

test("rejects unsuccessful or malformed replies and excess results", async () => {
  for (const reply of [
    null,
    { ok: false, skills: [] },
    { ok: "true", skills: [] },
    { ok: true },
    { ok: true, skills: [null] },
    { ok: true, skills: [{ skillId: "a" }, { skillId: "b" }] },
  ]) {
    await assert.rejects(checkSkillSearch({ call: async () => reply }, "one"));
  }
});

test("transport errors propagate, including timeouts", async () => {
  for (const kind of ["refused", "no-answer"]) {
    const err = Object.assign(new Error(kind), { kind });
    await assert.rejects(
      checkSkillSearch(
        {
          call: async () => {
            throw err;
          },
        },
        "default",
      ),
      err,
    );
  }
});

for (const drop of [false, true]) {
  test(
    drop ? "a dropped greeting fails promptly" : "the live command requests only read access",
    async (t) => {
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(server, "listening");
      t.after(() => {
        for (const ws of server.clients) ws.terminate();
        server.close();
      });
      const requests = [];
      server.on("connection", (ws) => {
        if (drop) return ws.terminate();
        ws.on("message", (buf) => {
          const { id, method, params } = JSON.parse(buf.toString());
          requests.push([method, params.scopes]);
          ws.send(JSON.stringify({ type: "res", id, ok: true, payload: { ok: true, skills: [] } }));
        });
        ws.send(JSON.stringify({ type: "event", event: "connect.challenge" }));
      });
      const probe = fileURLToPath(new URL("./skill-search-probe.mjs", import.meta.url));
      const run = promisify(execFile)(process.execPath, [probe, "one"], {
        timeout: 5000,
        env: {
          OPENCLAW_GATEWAY_TOKEN: "test",
          OPENCLAW_GATEWAY_URL: `ws://127.0.0.1:${server.address().port}`,
        },
      });
      if (drop) {
        await assert.rejects(run, { code: 1, stderr: /no-answer/ });
      } else {
        assert.match((await run).stdout, /0 results/);
        assert.deepEqual(requests, [
          ["connect", ["operator.read"]],
          ["fork.skill.search", undefined],
        ]);
      }
    },
  );
}
