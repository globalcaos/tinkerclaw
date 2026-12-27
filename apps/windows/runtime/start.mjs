import { fork, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { join, resolve, dirname, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { bridge, identity, listen, secret, verifiedAgent } from "./bridge.mjs";
const root = resolve(import.meta.dirname, "..");
const cli = join(root, "openclaw.mjs");
const print = (value) => console.log(JSON.stringify(value));
// Node keeps its own CA list; on Windows read the system store too, so a network that inspects HTTPS
// with a company root installed in Windows (Edge works) does not fail the ChatGPT sign-in or the gateway.
export function nodeFlags(platform = process.platform) {
  return platform === "win32" ? ["--use-system-ca"] : [];
}
export function profileEnv(home, source = process.env) {
  const env = {};
  for (const name of [
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "SystemDrive",
    "USERNAME",
    "USERDOMAIN",
    "PROCESSOR_ARCHITECTURE",
    // A company root saved as .pem: the one way out when IT will not touch the Windows store.
    "NODE_EXTRA_CA_CERTS",
  ])
    if (source[name]) env[name] = source[name];
  const state = join(home, ".openclaw");
  return {
    ...env,
    PATH: [dirname(process.execPath), join(source.SystemRoot, "System32"),
      join(source.SystemRoot, "System32", "WindowsPowerShell", "v1.0"), source.SystemRoot].join(
      ";",
    ),
    HOME: home,
    USERPROFILE: home,
    OPENCLAW_HOME: home,
    APPDATA: join(home, "Roaming"),
    LOCALAPPDATA: join(home, "Local"),
    TEMP: join(home, "Temp"),
    TMP: join(home, "Temp"),
    TMPDIR: join(home, "Temp"),
    CODEX_HOME: join(home, ".codex"),
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_PLUGIN_STAGE_DIR: join(home, "plugins"),
    OPENCLAW_CONFIG_PATH: join(state, "openclaw.json"),
    OPENCLAW_NO_RESPAWN: "1",
    NODE_DISABLE_COMPILE_CACHE: "1",
    OPENCLAW_DISABLE_BONJOUR: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_BUNDLED_PLUGINS_DIR: join(root, "dist", "extensions"),
  };
}
export function defaults(home) {
  return {
    gateway: {
      mode: "local",
      bind: "loopback",
      auth: { mode: "token" },
      controlUi: { enabled: false },
      reload: { mode: "off" },
    },
    ui: { assistant: { name: "TinkerClaw" } },
    logging: { file: join(home, "gateway.log"), redactSensitive: "tools" },
    agents: {
      defaults: {
        workspace: join(home, "workspace"),
        heartbeat: { every: "0m" },
        model: { primary: "openai-codex/gpt-5.5" },
        models: { "openai-codex/gpt-5.5": {} },
      },
    },
    cron: { enabled: false },
    update: { checkOnStart: false, auto: { enabled: false } },
    browser: { enabled: false },
    plugins: {
      allow: ["tinkerclaw-tinker", "tinkerclaw-budget-panel", "openai"],
      entries: {
        "tinkerclaw-tinker": { enabled: true, config: { voice: { engine: "browser" } } },
        "tinkerclaw-budget-panel": { enabled: true, config: { exposeModelConfig: true } },
        openai: { enabled: true },
      },
    },
  };
}
export function hasProvider(config) {
  return Object.values(config.auth?.profiles ?? {}).some(
    (profile) => profile?.provider === "openai-codex" && profile.mode === "oauth",
  );
}
// Packaged plugins use a separate dependency root. Match the directory
// convention in src/plugins/bundled-runtime-deps.ts and seed its two core
// packages from the verified payload. The desktop has no npm executable.
export function seedPluginDeps(env, app = root) {
  const {version} = JSON.parse(fs.readFileSync(join(app, "package.json"), "utf8"));
  if (!/^[0-9A-Za-z._-]+$/.test(version)) throw Error("Invalid package version");
  const key = createHash("sha256").update(resolve(app)).digest("hex").slice(0, 12);
  const target = join(env.OPENCLAW_PLUGIN_STAGE_DIR, `openclaw-${version}-${key}`, "node_modules");
  fs.mkdirSync(target, {recursive:true});
  for (const name of ["semver", "tslog"]) {
    const dest = join(target, name);
    if (fs.existsSync(join(dest, "package.json"))) continue;
    const tmp = fs.mkdtempSync(join(target, ".seed-"));
    fs.cpSync(join(app, "node_modules", name), tmp, {recursive:true});
    try {
      fs.renameSync(tmp, dest);
    } catch (error) {
      if (!fs.existsSync(join(dest, "package.json"))) throw error;
      fs.rmSync(tmp, {recursive:true, force:true});
    }
  }
  return target;
}
function prepare(env) {
  for (const dir of [env.OPENCLAW_STATE_DIR, env.APPDATA, env.LOCALAPPDATA, env.TEMP])
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(env.OPENCLAW_CONFIG_PATH))
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(defaults(env.HOME)), {
      flag: "wx",
      mode: 0o600,
    });
}
function deviceFor(home) {
  const key = join(home, "browser.pem");
  if (!fs.existsSync(key))
    fs.writeFileSync(
      key,
      generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }),
      { flag: "wx", mode: 0o600 },
    );
  const privateKey = createPrivateKey(fs.readFileSync(key));
  return identity(privateKey, createPublicKey(privateKey));
}
// Requests and replies stay inside the current user's private app data. A
// per-run directory makes an old stop request harmless after a crash.
async function lockProfile(home) {
  const lock = net.createServer((socket) => socket.destroy());
  const key = createHash("sha256").update(fs.realpathSync(home).toLowerCase()).digest("hex");
  lock.listen(process.platform === "win32" ? `\\\\.\\pipe\\TinkerClaw-${key}` : join(home, "supervisor.sock"));
  await once(lock, "listening");
  lock.unref();
  return lock;
}
export async function request(home, action) {
  const current = join(home, "current");
  if (!fs.existsSync(current)) return {ready:false, stopped:true};
  // After a crash only the profile marker survives. Take the same exclusive
  // lock as start before clearing it so we cannot erase a new supervisor.
  try {
    const lock = await lockProfile(home);
    try {
      fs.rmSync(current, { force: true });
      return {ready:false, stopped:true};
    } finally { lock.close(); }
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
  }
  const run = fs.existsSync(current) ? fs.readFileSync(current, "utf8") : "";
  if (!/^[\w-]{43}$/.test(run)) return { ready: false, stopped: true };
  const file = join(home, run, `${action}-${secret()}`);
  fs.writeFileSync(file, "", { flag: "wx" });
  try {
    const end = Date.now() + (action === "stop" ? 40000 : 8500);
    while (Date.now() < end) {
      if (fs.existsSync(file + ".json")) return JSON.parse(fs.readFileSync(file + ".json", "utf8"));
      await delay(80);
    }
    return { ready: false, error: "not-responding" };
  } finally {
    for (const suffix of ["", ".json"]) fs.rmSync(file + suffix, { force: true });
  }
}
export async function run(env, { home = env.HOME, entry = cli, onReady = print } = {}) {
  const lock = await lockProfile(home);
  const runId = secret(),
    dir = join(home, runId),
    current = join(home, "current");
  const reserve = net.createServer((socket) => socket.destroy());
  const port = await listen(reserve);
  const token = secret();
  const device = deviceFor(home);
  const gateway = JSON.parse(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8")).gateway;
  if (
    gateway.auth?.mode !== "token" ||
    gateway.auth.token ||
    gateway.controlUi?.enabled !== false ||
    gateway.controlUi.dangerouslyDisableDeviceAuth ||
    gateway.bind !== "loopback" ||
    gateway.mode !== "local"
  )
    throw Error("Unsafe profile");
  await new Promise((resolve) => reserve.close(resolve));
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(current, runId, { mode: 0o600 });
  const child = fork(entry, ["gateway", "run", "--bind", "loopback", "--port", String(port)], {
    cwd: home,
    windowsHide: true,
    env: {
      ...env,
      TC_OWNED: "1",
      OPENCLAW_GATEWAY_PORT: String(port),
      OPENCLAW_GATEWAY_TOKEN: token,
    },
    execArgv: [...nodeFlags(), "--import", new URL("./owned.mjs", import.meta.url).href],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  let stopping = false,
    exited = false,
    ready = false,
    front;
  const exit = new Promise((resolve) => {
    child.once("error", () => {
      if (!child.pid) {
        exited = true;
        resolve(1);
      }
    });
    child.once("exit", (code) => {
      exited = true;
      resolve(code);
    });
  });
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const pending = [];
  const reply = (file, value) => {
    fs.writeFileSync(file + ".tmp", JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(file + ".tmp", file + ".json");
  };
  try {
    front = await bridge({ port, token, device, agent: verifiedAgent(child, port) });
    const info = () => ({ ready: true, url: front.launch(), port: front.port, pid: process.pid });
    const deadline = Date.now() + 360000;
    while (!stopping && !exited) {
      if (!ready) {
        if (Date.now() > deadline) throw Error("Startup timeout");
        try {
          await front.page();
          ready = true;
          onReady(info());
        } catch {
          /* gateway still loading */
        }
      }
      for (const name of fs.readdirSync(dir)) {
        if (!/^(status|stop)-[\w-]{43}$/.test(name)) continue;
        const file = join(dir, name);
        fs.rmSync(file, { force: true });
        if (name.startsWith("stop-")) {
          pending.push(file);
          stop();
        } else if (ready && !stopping) {
          try {
            await front.page();
            reply(file, info());
          } catch {
            reply(file, { ready: false, error: "unavailable" });
          }
        } else reply(file, { ready: false, error: stopping ? "stopping" : "starting" });
      }
      if (!stopping) await delay(200);
    }
    if (!stopping) throw Error("Gateway exited");
  } finally {
    front?.close();
    if (child.connected) child.send("stop", () => {});
    const timer = setTimeout(() => {
      if (!exited) child.kill();
    }, 32000);
    const code = await exit;
    clearTimeout(timer);
    if (fs.existsSync(current) && fs.readFileSync(current, "utf8") === runId)
      fs.unlinkSync(current);
    lock.close();
    for (const file of pending) reply(file, { ready: false, stopped: true, graceful: code === 0 });
    if (pending.length) await delay(500);
    if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
}
async function main(action) {
  if (process.platform !== "win32" || !isAbsolute(process.env.LOCALAPPDATA ?? ""))
    throw Error("Requires Windows");
  const home = join(process.env.LOCALAPPDATA, "TinkerClaw", "profile");
  if (action === "status" || action === "stop") {
    const result = await request(home, action);
    print(result);
    if (result.error) process.exitCode = 1;
    return;
  }
  const env = profileEnv(home);
  prepare(env);
  const configured = () => hasProvider(JSON.parse(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8")));
  if (action === "account") {
    process.exitCode = configured() ? 0 : 2;
    return;
  }
  if (action === "start" || action === "login") seedPluginDeps(env);
  if (action === "start") return run(env);
  if (action === "login") {
    const login = spawn(
      process.execPath,
      [
        ...nodeFlags(),
        cli,
        "models",
        "auth",
        "login",
        "--provider",
        "openai-codex",
        "--method",
        "oauth",
        "--set-default",
      ],
      { env, cwd: home, stdio: "inherit" },
    );
    const [code] = await once(login, "exit");
    // The provider may return an empty result on cancellation.
    process.exitCode = code === 0 && configured() ? 0 : 1;
    return;
  }
  throw Error("Unknown action");
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main(process.argv[2]).catch((error) => {
    const kind = error.message === "Startup timeout" ? "startup-timeout" :
      error.message === "Gateway exited" ? "gateway-exit" : "runtime-failed";
    print({ ready: false, error: kind });
    process.exitCode = 1;
    process.exit(1);
  });
