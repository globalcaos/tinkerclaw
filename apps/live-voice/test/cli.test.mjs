import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { allowedArgs, runTicket } from "../lib/cli.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "fake-cli.mjs");

test("only the brief's read calls and the two confirmed actions may run; never sweep", () => {
  for (const ok of [
    ["list", "--json"],
    ["card", "list", "--json"],
    ["need", "list", "--json"],
    ["read", "agent:main:tinker:a", "4"],
    ["stop", "agent:main:tinker:a"],
    ["send", "agent:main:tinker:a", "/tmp/x", "--ask", "do it"],
  ])
    assert.equal(allowedArgs(ok), true, ok.join(" "));
  for (const bad of [
    ["sweep"],
    ["sweep", "--all"],
    ["list"],
    ["need", "add", "--title", "x"],
    ["delete", "agent:main:tinker:a", "--yes"],
    ["send", "agent:main:tinker:a", "/tmp/x"],
    ["read", "k", "4; rm -rf"],
    ["close", "k"],
    [],
    "list --json",
  ])
    assert.equal(allowedArgs(bad), false, String(bad));
});

test("runTicket runs the CLI as the mega-chat root, without a shell", async () => {
  const log = path.join(
    fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "lv-cli-")),
    "log.jsonl",
  );
  const env = { ...process.env, FAKE_CLI_LOG: log };
  const r = await runTicket(["list", "--json"], "agent:main:tinker:root0001", { cli: CLI, env });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).root, "agent:main:tinker:root0001");
  const lines = fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(lines, [{ args: ["list", "--json"], root: "agent:main:tinker:root0001" }]);
  const quoted = await runTicket(
    ["send", "k", "/tmp/f", "--ask", "a; $(touch /tmp/pwned) `x`"],
    "agent:main:tinker:r",
    { cli: CLI, env },
  );
  assert.equal(quoted.code, 0);
  assert.equal(
    JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n")[1]).args[4],
    "a; $(touch /tmp/pwned) `x`",
  );
  fs.rmSync(path.dirname(log), { recursive: true, force: true });
});

test("runTicket refuses a sweep and a caller that is not a root key", async () => {
  await assert.rejects(runTicket(["sweep"], "agent:main:tinker:r", { cli: CLI }), /not allowed/);
  await assert.rejects(runTicket(["list", "--json"], "", { cli: CLI }), /root key/);
});

test("a failing CLI resolves with its exit code instead of throwing", async () => {
  const r = await runTicket(["read", "k", "4"], "agent:main:tinker:r", {
    cli: path.join(HERE, "no-such-cli.mjs"),
  });
  assert.notEqual(r.code, 0);
});
