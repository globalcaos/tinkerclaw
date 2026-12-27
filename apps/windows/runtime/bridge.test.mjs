import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { bridge, listen, secret } from "./bridge.mjs";
import fs from "node:fs";
import os from "node:os";
import {join} from "node:path";
import { profileEnv, defaults, hasProvider, request, seedPluginDeps, nodeFlags } from "./start.mjs";
test("no inherited provider, profile or runtime overrides", () => {
  const env = profileEnv("/pilot", {
    SystemRoot: "C:/Windows",
    OPENAI_API_KEY: "other",
    OPENCLAW_HOME: "other",
    NODE_OPTIONS: "other",
    NODE_EXTRA_CA_CERTS: "C:/certs/company-root.pem",
  });
  assert.equal(env.OPENCLAW_HOME, "/pilot");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "C:/certs/company-root.pem");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  const config = defaults("/pilot");
  assert.equal(config.cron.enabled, false);
  assert.ok(config.plugins.allow.includes("tinkerclaw-budget-panel"));
  assert.equal(config.plugins.entries["tinkerclaw-budget-panel"].config.exposeModelConfig, true);
  assert.ok(Object.hasOwn(config.agents.defaults.models, config.agents.defaults.model.primary));
  assert.equal(config.plugins.entries["tinkerclaw-tinker"].config.voice.engine, "browser");
  assert.equal(config.gateway.bind, "loopback");
  assert.deepEqual(config.gateway.auth, { mode: "token" });
});
test("first run and cancelled sign-in stay on the connect screen", () => {
  assert.equal(hasProvider(defaults("/pilot")), false);
  const auth = {profiles:{ primary:{provider:"openai-codex", mode:"oauth"} }};
  assert.equal(hasProvider({auth}), true);
  auth.profiles.primary.mode = "api_key";
  assert.equal(hasProvider({auth}), false);
  assert.equal(hasProvider({auth:{profiles:{}}}), false);
});
test("the packaged plugin cache works without npm on first and later launches", (t) => {
  const home = fs.mkdtempSync(join(os.tmpdir(), "tc-plugins-"));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const env = profileEnv(home, {SystemRoot:"C:/Windows"});
  const app = join(home, "App With Spaces");
  for (const name of ["semver", "tslog"]) {
    const packageDir = join(app, "node_modules", name);
    fs.mkdirSync(packageDir, {recursive:true});
    fs.writeFileSync(join(packageDir, "package.json"), JSON.stringify({name}));
  }
  fs.writeFileSync(join(app, "package.json"), JSON.stringify({version:"1.2.3"}));
  const target = seedPluginDeps(env, app);
  assert.equal(seedPluginDeps(env, app), target);
  assert.deepEqual(fs.readdirSync(target).sort(), ["semver", "tslog"]);
});
test("stop recovers a stale marker without touching the old profile", async (t) => {
  const home = fs.mkdtempSync(join(os.tmpdir(), "tc-run-"));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const run=secret();
  fs.mkdirSync(join(home, run));
  fs.writeFileSync(join(home, "current"), run);
  fs.writeFileSync(join(home, "marker"), "keep");
  assert.deepEqual(await request(home,"stop"), {ready:false, stopped:true});
  assert.equal(fs.existsSync(join(home,"current")),false);
  assert.equal(fs.readFileSync(join(home,"marker"), "utf8"), "keep");
});
test("one use launch, origin check, private page and no upstream token", async (t) => {
  const token = secret();
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    if (req.url === "/tinker/app.js") {
      res.setHeader("Content-Security-Policy", "object-src 'none'");
      return res.writeHead(200, { "Content-Type": "application/javascript" }).end("1;");
    }
    res.setHeader("Content-Security-Policy-Report-Only", "script-src 'nonce-n1'");
    res.setHeader("Content-Security-Policy", "script-src 'self' 'nonce-n1'; frame-ancestors 'self'");
    res.end(
      `<!-- "${token}" --><script nonce="n1">window.__TINKER_CONFIG={"token":"${token}"}</script><script type="module"></script>`,
    );
  });
  const port = await listen(server);
  t.after(() => server.close());
  const front = await bridge({ port, token, agent: new http.Agent() });
  t.after(() => front.close());
  const url = new URL(front.launch());
  assert.ok(!url.href.includes(token));
  const redeem = (origin) =>
    fetch(url.origin + "/exchange", {
      method: "POST",
      headers: { origin, "X-Launch": url.hash.slice(1) },
    });
  assert.equal((await redeem("https://other.invalid")).status, 403);
  const response = await redeem(url.origin);
  assert.equal(response.status, 200);
  const session = await response.text();
  assert.equal(session.length, 43);
  assert.equal((await redeem(url.origin)).status, 403);
  const page = url.origin + "/tinker/";
  assert.equal((await fetch(page)).status, 403);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const answer = await fetch(page, { headers: { cookie } });
  // The gateway's policy for this copy of the page comes along, and the page still stands in no frame at all.
  assert.equal(
    answer.headers.get("content-security-policy"),
    "script-src 'self' 'nonce-n1'; frame-ancestors 'self', frame-ancestors 'none'",
  );
  assert.equal(answer.headers.get("content-security-policy-report-only"), "script-src 'nonce-n1'");
  const asset = await fetch(page + "app.js", { headers: { cookie } });
  assert.equal(asset.headers.get("content-security-policy"), "object-src 'none'");
  await asset.text();
  const report = await fetch(page + "api/csp-report", { method: "POST", headers: { cookie } });
  assert.equal(report.status, 403, "reporting cannot bypass the API login");
  const html = await answer.text();
  assert.match(html, /<script nonce="n1">window\.__TINKER_CONFIG/);
  assert.ok(!html.includes(token));
  assert.ok(!html.includes(session));
  assert.ok(html.includes(`window.__TINKER_CONFIG={"token":sessionStorage.getItem('tc.launch')`));
  const help = await fetch(page + "login", { headers: { cookie } });
  assert.equal(help.status, 403);
  assert.match(await help.text(), /choose Open Tinker/);
});

test("Windows children read the Windows certificate store", () => {
  assert.deepEqual(nodeFlags("win32"), ["--use-system-ca"]);
  assert.deepEqual(nodeFlags("linux"), []);
  const src = fs.readFileSync(new URL("./start.mjs", import.meta.url), "utf8");
  assert.equal(src.split("...nodeFlags()").length - 1, 2, "login spawn and gateway fork both pass the flag");
  assert.match(src, /\[\s*\.\.\.nodeFlags\(\),\s*cli,/, "login: the flag comes before the script, so Node reads it");
  assert.match(src, /execArgv:\s*\[\s*\.\.\.nodeFlags\(\),/, "gateway: the flag is a Node option of the fork");
});
