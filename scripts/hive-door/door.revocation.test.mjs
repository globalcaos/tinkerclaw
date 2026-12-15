// node --test scripts/hive-door/door.revocation.test.mjs
// A bad request target must not stop the door; a rotation must end the old sessions; a write made
// from an old copy of the people table must not bring back a revoked person.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createDoor } from "./door.mjs";
import { sha256Hex } from "./table.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "door-tokens.mjs");
const GW = "REAL-GATEWAY-SECRET-5555555555";
const T = {
  alice: "alice-token-aaaaaaaa",
  bob: "bob-token-bbbbbbbb",
  carol: "carol-token-cccccccc",
  dave: "dave-token-dddddddd",
  erin: "erin-token-eeeeeeee",
};
let tmp, tableFile, upstream, door, port;

function httpReq(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      const b = [];
      res.on("data", (d) => b.push(d));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(b).toString(),
        }),
      );
    });
    r.on("error", reject);
    if (body) {
      r.write(body);
    }
    r.end();
  });
}
async function login(token) {
  const r = await httpReq("POST", "/tinker/login", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `token=${encodeURIComponent(token)}`,
  });
  return { status: r.status, cookie: r.headers["set-cookie"]?.[0]?.split(";")[0] };
}
const seat = async (cookie) =>
  (await httpReq("GET", "/tinker/api/seat", { headers: { cookie } })).status;
const api = (cookie, p, body) =>
  httpReq("POST", `/tinker/door/api/${p}`, {
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
const table = () => JSON.parse(fs.readFileSync(tableFile, "utf8"));
const statusOf = (id) => table().find((r) => r.operatorId === id).status;
/** What `door-tokens.mjs revoke` does, done in this process so the timing is exact. */
function revokeOnDisk(id) {
  const t = table();
  Object.assign(
    t.find((r) => r.operatorId === id),
    { status: "revoked", revokedAt: "x" },
  );
  fs.writeFileSync(tableFile, JSON.stringify(t));
}
const cli = (...args) =>
  spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, DOOR_STATE_DIR: tmp },
    encoding: "utf8",
  });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "door-rev-"));
  tableFile = path.join(tmp, "tokens.json");
  const row = (id, admin = false) => ({
    tokenId: `t_${id}`,
    operatorId: id,
    displayName: id,
    seatId: id,
    hash: sha256Hex(T[id]),
    status: "active",
    admin,
  });
  fs.writeFileSync(tableFile, JSON.stringify(Object.keys(T).map((id) => row(id, id === "alice"))));
  upstream = http.createServer((_q, s) =>
    s.writeHead(200, { "content-type": "application/json" }).end("{}"),
  );
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  door = createDoor({
    stateDir: tmp,
    upstream: `127.0.0.1:${upstream.address().port}`,
    gatewayToken: GW,
  });
  await new Promise((r) => door.server.listen(0, "127.0.0.1", r));
  port = door.server.address().port;
});
after(() => {
  door.server.close();
  upstream.close();
});

describe("door: bad request targets", () => {
  it("a request for `//` gets 400 and the door keeps answering", async () => {
    const reply = await new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () =>
        s.write("GET // HTTP/1.1\r\nHost: door\r\nConnection: close\r\n\r\n"),
      );
      let got = "";
      s.on("data", (d) => (got += d));
      s.on("end", () => resolve(got));
      s.on("error", () => resolve(got));
      s.setTimeout(1500, () => {
        s.destroy();
        resolve(got);
      });
    });
    assert.match(reply, /^HTTP\/1\.1 400 /);
    assert.equal((await httpReq("GET", "/tinker/login")).status, 200);
  });
});

describe("door: rotation ends the old sessions", () => {
  it("a rotation from the admin page stops a cookie made with the old token", async () => {
    const admin = (await login(T.alice)).cookie;
    const old = (await login(T.bob)).cookie;
    assert.equal(await seat(old), 200);
    assert.equal((await api(admin, "users/bob/rotate")).status, 200);
    assert.equal(await seat(old), 401);
  });

  it("rotating a revoked person does not bring back their old cookie", async () => {
    const admin = (await login(T.alice)).cookie;
    const old = (await login(T.carol)).cookie;
    assert.equal((await api(admin, "users/carol/revoke")).status, 200);
    assert.equal(await seat(old), 401);
    assert.equal((await api(admin, "users/carol/rotate")).status, 200);
    assert.equal(await seat(old), 401);
  });

  it("a rotation from the terminal stops a cookie made with the old token", async () => {
    const old = (await login(T.dave)).cookie;
    assert.equal(await seat(old), 200);
    const r = cli("rotate", "dave");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(await seat(old), 401);
  });
});

describe("door: an old copy of the table never undoes a revocation", () => {
  it("an admin call whose body arrives late does not restore a person revoked meanwhile", async () => {
    const admin = (await login(T.alice)).cookie;
    assert.equal(
      (
        await httpReq("POST", "/tinker/door/api/users", {
          headers: { cookie: admin, "content-type": "application/json" },
          body: JSON.stringify({ displayName: "Fred" }),
        })
      ).status,
      200,
    );
    const gina = await httpReq("POST", "/tinker/door/api/users", {
      headers: { cookie: admin, "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Gina" }),
    });
    const ginaToken = JSON.parse(gina.body).token;
    // start rotating fred, hold the body back
    const slow = new Promise((resolve, reject) => {
      const r = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/tinker/door/api/users/fred/rotate",
          headers: { cookie: admin, "content-type": "application/json", "content-length": 2 },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      r.on("error", reject);
      r.flushHeaders();
      setTimeout(() => {
        // while fred's body is in flight, another admin call revokes gina
        api(admin, "users/gina/revoke")
          .then((x) => {
            assert.equal(x.status, 200);
            assert.equal(statusOf("gina"), "revoked");
            r.end("{}");
          })
          .catch(reject);
      }, 100);
    });
    assert.equal(await slow, 200);
    assert.equal(statusOf("gina"), "revoked");
    assert.equal((await login(ginaToken)).status, 401);
  });

  it("a login just after a terminal revocation is refused and does not restore the row", async () => {
    // a failed login reads the table through the 500 ms cache
    assert.equal((await login("not-a-token-xxxxxxxx")).status, 401);
    revokeOnDisk("erin");
    const r = await login(T.erin);
    assert.equal(r.status, 401);
    assert.equal(statusOf("erin"), "revoked");
  });

  it("`remember` waiting on stdin does not restore a person revoked meanwhile", async () => {
    const t = table();
    t.push({
      tokenId: "t_hank",
      operatorId: "hank",
      displayName: "hank",
      seatId: "hank",
      hash: sha256Hex("hank-token-hhhhhhhh"),
      status: "active",
      admin: false,
    });
    fs.writeFileSync(tableFile, JSON.stringify(t));
    const p = spawn(process.execPath, [CLI, "remember", "alice"], {
      env: { ...process.env, DOOR_STATE_DIR: tmp },
    });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    await new Promise((r) => setTimeout(r, 300)); // the CLI has loaded the table and waits on stdin
    revokeOnDisk("hank");
    p.stdin.end(T.alice + "\n");
    const code = await new Promise((r) => p.on("close", r));
    assert.equal(code, 0, err);
    assert.equal(statusOf("hank"), "revoked");
    assert.equal(table().find((r) => r.operatorId === "alice").token, T.alice);
  });
});
