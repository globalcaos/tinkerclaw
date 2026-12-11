import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addDevice, createDoor, revokeDevice } from "./phone-door/door.mjs";

const route = "/api/gantt/area/synthetic";
const action = { "X-Tinker-Action": "gantt-area" };

async function boot(t, enabled, hive, enroll = true, doorOptIn = enabled === "1", megachat = true) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "area-snapshot-test-"));
  const dir = path.join(home, ".openclaw/data/megachat-gantt/synthetic");
  await fs.mkdir(dir, { recursive: true });
  // 2026-12-11: the feed answers only while the mega-chat plugin is on in openclaw.json.
  await fs.writeFile(
    path.join(home, ".openclaw/openclaw.json"),
    JSON.stringify({ plugins: { entries: { "tinkerclaw-megachat": { enabled: megachat } } } }),
  );
  await fs.writeFile(path.join(dir, "all.json"), '{"contract":1,"lanes":[]}');
  await fs.symlink(path.join(dir, "all.json"), path.join(dir, "today.json"));
  const devices = path.join(home, "devices");
  const owner = addDevice(devices, "Synthetic owner");
  const guest = addDevice(devices, "Synthetic guest");
  const root = path.join(home, "fixture");
  await fs.mkdir(path.join(root, "scripts", "lib"), { recursive: true });
  await fs.mkdir(path.join(root, "tinker-ui", "dist"), { recursive: true });
  await fs.writeFile(path.join(root, "tinker-ui", "dist", "index.html"), "<html></html>");
  for (const file of ["tinker-prod-ui.mjs", "lib/checkout-drift.mjs", "lib/longjob-trail.mjs"]) {
    await fs.copyFile(
      fileURLToPath(new URL(file, import.meta.url)),
      path.join(root, "scripts", file),
    );
  }
  await fs.symlink(
    fileURLToPath(new URL("phone-door/", import.meta.url)),
    path.join(root, "scripts/phone-door"),
  );
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, [path.join(root, "scripts/tinker-prod-ui.mjs")], {
    env: {
      ...process.env,
      HOME: home,
      OPENCLAW_GATEWAY_TOKEN: "synthetic-token",
      TINKER_PROD_PORT: String(port),
      TINKER_OWNER_AREA_HISTORY: enabled,
      TINKER_REQUIRE_SEAT: hive,
      PHONE_DOOR_DIR: devices,
      TINKER_GANTT_OWNER_DEVICE_IDS: enroll ? owner.row.id : "",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
    await fs.rm(home, { recursive: true, force: true });
  });
  await Promise.race([
    (async () => {
      let out = "";
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        out += chunk;
        if (out.includes("production Tinker")) return;
      }
      throw new Error("server did not start");
    })(),
    exited.then(([code]) => {
      throw new Error(`server exited ${code}`);
    }),
  ]);
  const { server } = createDoor({
    dir: devices,
    upstream: `127.0.0.1:${port}`,
    tripDir: home,
    ownerAreaHistory: doorOptIn,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const auth = { ...action, "x-jarvis-device": owner.token };
  return {
    auth,
    owner,
    guest,
    devices,
    get: (suffix = "", options = { headers: auth }) =>
      fetch(`http://127.0.0.1:${port}${route}${suffix}`, options),
    viaDoor: (headers) => fetch(`http://127.0.0.1:${server.address().port}${route}`, { headers }),
  };
}

test("owner area route streams only requested snapshots and is read-only", async (t) => {
  const { get, auth } = await boot(t, "1", "0");
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(await response.json(), { contract: 1, lanes: [] });
  for (const [suffix, options, expected] of [
    ["", {}, 403],
    ["", { headers: action }, 403],
    [
      "",
      { headers: { ...action, "x-jarvis-device": "invalid-credential", "x-owner": "true" } },
      403,
    ],
    ["", { headers: { ...auth, "sec-fetch-site": "same-site" } }, 403],
    ["", { headers: { ...auth, "x-tinker-seat": "team" } }, 403],
    ["", { headers: { ...auth, origin: "https://example.test" } }, 403],
    ["", { method: "POST", headers: auth }, 405],
    ["/extra", undefined, 400],
    ["?range=month", undefined, 400],
    ["?range=week", undefined, 404],
    ["?range=today", undefined, 404],
  ]) {
    const result = await get(suffix, options);
    assert.equal(result.status, expected);
    await result.body.cancel();
  }
});

for (const [name, enabled, hive, megachat] of [
  ["disabled", "0", "0", true],
  ["hive", "1", "1", true],
  ["mega-chat plugin off", "1", "0", false],
]) {
  test(`${name} server does not serve area history`, async (t) => {
    const { get } = await boot(t, enabled, hive, true, enabled === "1", megachat);
    const result = await get();
    assert.equal(result.status, 403);
    await result.body.cancel();
  });
}

test("phone door admits only the enrolled active owner credential", async (t) => {
  const { owner, guest, devices, auth, viaDoor } = await boot(t, "1", "0");
  for (const [headers, expected] of [
    [action, 401],
    [{ ...action, "x-jarvis-device": guest.token }, 403],
    [auth, 200],
    [{ ...auth, origin: "https://example.test" }, 403],
    [{ ...auth, origin: "null" }, 403],
    [{ ...auth, "x-tinker-seat": "team" }, 403],
    [{ ...auth, "sec-fetch-site": "same-site" }, 403],
    [{ ...action, cookie: `jarvis_device=${owner.token}` }, 200],
    [{ ...auth, cookie: `jarvis_device=${guest.token}` }, 403],
  ]) {
    const result = await viaDoor(headers);
    assert.equal(result.status, expected);
    await result.body.cancel();
  }
  revokeDevice(devices, owner.row.id);
  const result = await viaDoor(auth);
  assert.equal(result.status, 401);
  await result.body.cancel();
});

test("enabled service without enrollment refuses a paired device", async (t) => {
  const { viaDoor, auth } = await boot(t, "1", "0", false);
  const result = await viaDoor(auth);
  assert.equal(result.status, 403);
  await result.body.cancel();
});

test("door does not forward owner credentials without its own opt-in", async (t) => {
  const { get, viaDoor, auth } = await boot(t, "1", "0", true, false);
  const direct = await get();
  assert.equal(direct.status, 200);
  await direct.body.cancel();
  const proxied = await viaDoor(auth);
  assert.equal(proxied.status, 403);
  await proxied.body.cancel();
});
