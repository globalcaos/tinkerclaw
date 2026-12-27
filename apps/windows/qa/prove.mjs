// Run from the unpacked test copy with its own node.exe and a QA-only playwright-core.
// Only the test process gets a synthetic home. Never automate the user's provider account.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");
const hash = (filename) => createHash("sha256").update(fs.readFileSync(filename)).digest("hex");
assert.equal(process.platform, "win32", "Windows evidence must come from Windows");
assert.equal(process.arch, "x64");
assert.equal(fs.realpathSync(process.execPath).toLowerCase(), fs.realpathSync(path.join(root, "node.exe")).toLowerCase());
const output = fs.mkdtempSync(path.join(root, "proof-"));
const home = path.join(output, "New User");
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(OPENCLAW_|TINKER_|TC_|ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|GOOGLE_|GEMINI_|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}
Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "AppData", "Local"), APPDATA: path.join(home, "AppData", "Roaming") });
for (const dir of [env.LOCALAPPDATA, env.APPDATA]) fs.mkdirSync(dir, {recursive:true});
const runtime = path.join(root, "runtime", "start.mjs");
const opts = {cwd:root, env, windowsHide:true};
const account = spawn(process.execPath, [runtime, "account"], {...opts, stdio:"ignore"});
const [accountResult] = await once(account, "exit");
assert.equal(accountResult, 2, "Expected first run without a configured provider");
const db = new (require("better-sqlite3"))(":memory:");
assert.equal(db.prepare("SELECT 1 AS ok").get().ok, 1);
db.close();
const report = { platform:process.platform, arch:process.arch, os:os.release(), node:process.version,
  bridgeSha256:hash(path.join(root,"runtime","bridge.mjs")), launcherSha256:hash(path.join(root,"TinkerClaw.exe")),
  manifestSha256:hash(path.join(root,"payload-manifest.json")),
  gatewaySha256:hash(path.join(root,"dist","entry.js")), uiSha256:hash(path.join(root,"tinker-ui","dist","index.html")),
  startedAt:new Date().toISOString(), newProfile:true, sqlite:true, hello:false, rpc:false, stopped:false };
const child = spawn(process.execPath, [runtime,"start"], {...opts, stdio:["ignore","pipe","pipe"]});
const exited = once(child, "exit");
let browser;
let stage = "startup";
let ready;
let failure;
child.stderr.resume();
try {
  const lines = createInterface({input:child.stdout});
  const timer = setTimeout(()=>lines.close(), 420000);
  try {
    for await (const line of lines) {
      if (!line.startsWith("{")) continue;
      const item = JSON.parse(line);
      if (item.ready === true) {ready=item; break;}
      if (["startup-timeout","gateway-exit","runtime-failed"].includes(item.error)) stage = item.error;
    }
  } finally {clearTimeout(timer); lines.close();child.stdout.resume();}
  report.startupMs = Date.now() - Date.parse(report.startedAt);
  assert.ok(ready, "No ready event");
  const url = new URL(ready.url);
  assert.ok(["127.0.0.1","localhost"].includes(url.hostname) && url.protocol === "http:");
  stage = "repeat launch";
  const fresh = JSON.parse(execFileSync(process.execPath,[runtime,"status"],{...opts,timeout:15000,encoding:"utf8"}));
  assert.ok(fresh.ready && fresh.pid === child.pid && fresh.port === ready.port && fresh.url !== ready.url);
  report.repeatLaunch = true;
  stage = "browser";
  browser = await chromium.launch({channel:"msedge",headless:true,env,timeout:120000});
  report.edge = browser.version();
  const context = await browser.newContext({viewport:{width:1440,height:940}});
  const page = await context.newPage();
  await context.route("**/*",route => new URL(route.request().url()).origin === url.origin ?
    route.continue() : route.abort());
  report.pageErrors = 0;
  page.on("pageerror", () => { report.pageErrors++; });
  let histories = 0;
  page.on("websocket", socket=>{
    const methods = new Map();
    socket.on("framesent", ({payload})=>{
      try {const frame=JSON.parse(String(payload));if(frame.type==="req") methods.set(frame.id,frame.method);} catch {}
    });
    socket.on("framereceived", ({payload})=>{
      try {
        const f=JSON.parse(String(payload));
        if(f.type!=="res" || !f.ok) return;
        const method=methods.get(f.id);
        if(method==="connect" && f.payload?.type==="hello-ok") report.hello=true;
        if(report.hello && method === "chat.history") { report.rpc=true; histories++; }
        if(report.hello && method === "config.models" && f.payload?.primary === "openai-codex/gpt-5.5") report.models=true;
      } catch {}
    });
  });
  stage="browser handoff";
  await page.goto(ready.url,{waitUntil:"domcontentloaded",timeout:45000});
  stage="composer";
  await page.locator("#chat-textarea").waitFor({state:"visible",timeout:45000});
  await page.locator("#messages").waitFor({state:"attached"});
  stage="gateway handshake";
  for(let i=0;i<300 && !report.rpc;i++) await pause(100);
  assert.ok(report.hello && report.rpc);
  stage = "chat ready";
  await page.locator("#history-loading-main").waitFor({state:"hidden",timeout:15000});
  await page.waitForFunction(()=>document.title.toLowerCase().includes("tinkerclaw"),null,{timeout:15000});
  assert.ok(["127.0.0.1","localhost"].includes(new URL(page.url()).hostname));
  stage = "model list";
  await page.locator("#budget-panel .model-list").waitFor({state:"visible",timeout:30000});
  assert.ok(!(await page.locator("#budget-panel").innerText()).includes("Loading config"));
  assert.equal(report.models, true);
  const primary = /Configured primary:\s*GPT[ -]5\.5/i;
  await page.locator("#budget-panel").getByText(primary).first().waitFor({timeout:30000});
  stage = "reopen tab";
  assert.equal(new URL(page.url()).hash, "");
  const other = await context.newPage();
  await other.goto(url.origin+"/tinker/", {waitUntil:"domcontentloaded"});
  await other.getByText("choose Open Tinker", {exact:false}).waitFor({timeout:15000});
  assert.equal(await other.locator("#chat-textarea").count(), 0);
  report.directTabRefused = true;
  await other.close();
  stage = "reload";
  const before = histories;
  await page.reload({waitUntil:"domcontentloaded"});
  await page.locator("#chat-textarea").waitFor({state:"visible",timeout:45000});
  await page.locator("#budget-panel").getByText(primary).first().waitFor({timeout:30000});
  for(let i=0;i<300 && histories===before;i++) await pause(100);
  assert.ok(histories>before);
  await page.locator("#history-loading-main").waitFor({state:"hidden",timeout:15000});
  report.reload = true;
  assert.equal(report.pageErrors, 0);
  report.title=await page.title();
  report.pathname=new URL(page.url()).pathname === "/tinker/" ? "/tinker/" : "other";
  assert.equal(report.pathname,"/tinker/");
  report.speech=await page.evaluate(()=>({synthesis:"speechSynthesis" in window,microphone:!!navigator.mediaDevices?.getUserMedia,secure:window.isSecureContext}));
  stage="picture";
  const picture=path.join(output,"tinker-windows.png");
  await page.screenshot({path:picture, animations:"disabled"});
  report.pictureSha256=hash(picture);
  stage="stop";
} catch(err) {
  // Browser and Node errors can contain the single-use launch address.
  failure = {stage, code:err.code || err.name};
} finally {
  await browser?.close().catch(()=>{});
  if(ready && child.exitCode===null) {
    try {
      const result = JSON.parse(execFileSync(process.execPath,[runtime,"stop"],{...opts,timeout:50000,encoding:"utf8"}));
      report.graceful = result.stopped && result.graceful;
      if (!report.graceful) failure ??= {stage:"stop"};
    } catch { failure ??= {stage:"stop"}; }
  }
  if(child.exitCode===null) await Promise.race([exited,pause(10000,null,{ref:false})]);
  report.stopped = child.exitCode === 0;
  report.exitCode = child.exitCode;
  if (report.stopped) {
    try {
      const idle = JSON.parse(execFileSync(process.execPath,[runtime,"status"],{...opts,timeout:15000,encoding:"utf8"}));
      report.idle = idle.stopped === true && !idle.ready;
      if (!report.idle) failure ??= {stage:"idle"};
    } catch { failure ??= {stage:"idle"}; }
  }
  if(!report.stopped){ if(child.exitCode === null) child.kill(); failure ??= {stage:"shutdown"}; }
  report.failure=failure ?? null;
  fs.writeFileSync(path.join(output,"proof.json"),JSON.stringify(report,null,2));
  console.log(JSON.stringify({folder:path.basename(output),...report}));
  if(failure) process.exitCode=1;
}
