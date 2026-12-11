#!/usr/bin/env node
// FORK 2026-12-08 (offload v2, lane G) — the codex app-server as its own systemd user unit.
//
// WHY. A GPT turn on the codex harness used to start `codex app-server` as a stdio child of the
// gateway, so the model loop's process, its shell commands and their memory sat in the gateway's
// cgroup and competed with its event loop. This writes `codex-app-server.service`: one long-lived
// app-server on a loopback websocket, in the chat workers' slice, below the gateway's CPU weight,
// first in line for the OOM killer. The gateway connects to it with
// `plugins.entries.codex.config.appServer = { transport: "websocket", url: "ws://127.0.0.1:<port>" }`
// (extensions/codex/src/app-server/transport-websocket.ts retries the connect while the unit restarts).
//
// SAME BINARY. ExecStart is the native binary of the managed `@openai/codex` package the harness
// resolves (extensions/codex/src/app-server/managed-binary.ts: node_modules/.bin/codex at the plugin
// root and its parents), found the way that package's own launcher (bin/codex.js) finds it, so no
// extra node process stays resident. `--codex-bin` names another binary (a newer codex).
//
// SAME ENV. The harness spawns the stdio child with the gateway's environment; the unit copies the
// non-secret part of the gateway unit's environment (PATH, CODEX_HOME, locale, TZ) and never passes
// an API key: the app-server signs in with the ChatGPT login under CODEX_HOME.
//
// AUTH. `--listen ws://127.0.0.1:<port>` binds loopback only; codex requires `--ws-auth` only for
// non-loopback listeners. Any local process of any user could connect, as with any loopback port;
// see the bible (tool-loop.md) for why that is accepted on a single-owner host.
//
// Usage: node scripts/codex-app-server-unit.mjs install|status|uninstall|print
//          [--port 4731] [--codex-bin <path>] [--slice work-chats.slice] [--from-unit openclaw-gateway.service]

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const UNIT_NAME = "codex-app-server.service";
export const DEFAULT_PORT = 4731;
export const DEFAULT_SLICE = "work-chats.slice";
export const DEFAULT_FROM_UNIT = "openclaw-gateway.service";
/** Below the gateway's CPUWeight (1000 on the reference host); the slice's own default weight. */
export const DEFAULT_CPU_WEIGHT = 100;
/** Gateway environment keys the app-server needs; everything else (tokens, keys) stays out. */
export const COPIED_ENV_KEYS = ["PATH", "CODEX_HOME", "LANG", "LC_ALL", "TZ"];
/** Never inherited from the user manager either: the app-server must use the ChatGPT login. */
export const UNSET_ENV_KEYS = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"];

const PLATFORM_PACKAGE_BY_TARGET = {
  "x86_64-unknown-linux-musl": "@openai/codex-linux-x64",
  "aarch64-unknown-linux-musl": "@openai/codex-linux-arm64",
  "x86_64-apple-darwin": "@openai/codex-darwin-x64",
  "aarch64-apple-darwin": "@openai/codex-darwin-arm64",
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function targetTripleFor(platform = process.platform, arch = process.arch) {
  if (platform === "linux" || platform === "android") {
    return arch === "x64"
      ? "x86_64-unknown-linux-musl"
      : arch === "arm64"
        ? "aarch64-unknown-linux-musl"
        : null;
  }
  if (platform === "darwin") {
    return arch === "x64"
      ? "x86_64-apple-darwin"
      : arch === "arm64"
        ? "aarch64-apple-darwin"
        : null;
  }
  return null;
}

/** The plugin roots the harness searches, in its order (managed-binary.ts). */
export function managedPackageCandidates(repoRoot = REPO_ROOT) {
  const pluginRoot = path.join(repoRoot, "extensions", "codex");
  return [pluginRoot, path.dirname(pluginRoot), repoRoot].map((root) =>
    path.join(root, "node_modules", "@openai", "codex"),
  );
}

/**
 * The managed codex package and its native binary, found as bin/codex.js finds it.
 * `deps` is for tests: { exists(path), realpath(path), readJson(path), resolveFrom(pkgJson, request) }.
 */
export function resolveManagedCodexBinary(params = {}) {
  const deps = {
    exists: (p) => fs.existsSync(p),
    realpath: (p) => fs.realpathSync(p),
    readJson: (p) => JSON.parse(fs.readFileSync(p, "utf8")),
    resolveFrom: (pkgJson, request) => createRequire(pkgJson).resolve(request),
    ...params.deps,
  };
  const triple = targetTripleFor(params.platform, params.arch);
  if (!triple) {
    throw new Error(
      `no codex binary for ${params.platform ?? process.platform}/${params.arch ?? process.arch}`,
    );
  }
  const candidate = managedPackageCandidates(params.repoRoot).find((dir) =>
    deps.exists(path.join(dir, "package.json")),
  );
  if (!candidate) {
    throw new Error(
      "managed @openai/codex not found (run pnpm install in the checkout, or pass --codex-bin)",
    );
  }
  const packageRoot = deps.realpath(candidate);
  const packageJson = path.join(packageRoot, "package.json");
  const version = String(deps.readJson(packageJson).version ?? "");
  let vendorRoot;
  try {
    vendorRoot = path.join(
      path.dirname(
        deps.resolveFrom(packageJson, `${PLATFORM_PACKAGE_BY_TARGET[triple]}/package.json`),
      ),
      "vendor",
    );
  } catch {
    vendorRoot = path.join(packageRoot, "vendor");
  }
  const binary = path.join(vendorRoot, triple, "bin", "codex");
  if (!deps.exists(binary)) {
    throw new Error(`codex binary missing at ${binary} (optional dependency not installed)`);
  }
  return { binary, packageRoot, version };
}

/** `Environment=` lines of a unit as a map (systemctl show -p Environment output). */
export function parseSystemdEnvironment(text) {
  const out = {};
  const line = String(text ?? "")
    .replace(/^Environment=/, "")
    .trim();
  // systemd quotes a value with spaces as "KEY=a b"; plain pairs are space separated.
  for (const match of line.matchAll(/"([^"]*)"|(\S+)/g)) {
    const pair = match[1] ?? match[2];
    const eq = pair.indexOf("=");
    if (eq > 0) {
      out[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return out;
}

function quoteEnvValue(key, value) {
  const pair = `${key}=${value}`;
  return /[\s"\\]/.test(pair) ? `"${pair.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : pair;
}

/** The unit file. Pure, so the merge step can read exactly what will be installed (`print`). */
export function buildCodexAppServerUnit(opts) {
  const port = Number(opts.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`bad port: ${opts.port}`);
  }
  if (!opts.binary || !path.isAbsolute(opts.binary)) {
    throw new Error("the codex binary must be an absolute path");
  }
  const env = {};
  for (const key of COPIED_ENV_KEYS) {
    const value = opts.env?.[key];
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }
  if (opts.packageRoot) {
    // What bin/codex.js sets before it execs the native binary.
    env.CODEX_MANAGED_PACKAGE_ROOT = opts.packageRoot;
    env.CODEX_MANAGED_BY_PNPM = "1";
  }
  const lines = [
    "# Written by scripts/codex-app-server-unit.mjs (TinkerClaw offload v2). Reinstall rather than edit.",
    "[Unit]",
    "Description=Codex app-server for TinkerClaw GPT turns (loopback websocket)",
    "After=network.target",
    "StartLimitIntervalSec=300",
    "StartLimitBurst=10",
    "",
    "[Service]",
    "Type=simple",
    `Slice=${opts.slice ?? DEFAULT_SLICE}`,
    `ExecStart=${opts.binary} app-server --listen ws://127.0.0.1:${port}`,
    ...Object.entries(env).map(([key, value]) => `Environment=${quoteEnvValue(key, value)}`),
    `UnsetEnvironment=${UNSET_ENV_KEYS.join(" ")}`,
    `CPUWeight=${opts.cpuWeight ?? DEFAULT_CPU_WEIGHT}`,
    "Nice=5",
    "OOMScoreAdjust=500",
    // A shell command codex ran that the kernel kills must not take the server down with it.
    "OOMPolicy=continue",
    "Restart=on-failure",
    "RestartSec=2",
    "TimeoutStopSec=20",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return lines.join("\n");
}

export function parseArgs(argv) {
  const out = {
    command: argv[0],
    port: DEFAULT_PORT,
    slice: DEFAULT_SLICE,
    fromUnit: DEFAULT_FROM_UNIT,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--port") {
      out.port = Number(value);
      i += 1;
    } else if (flag === "--codex-bin") {
      out.codexBin = value;
      i += 1;
    } else if (flag === "--slice") {
      out.slice = value;
      i += 1;
    } else if (flag === "--from-unit") {
      out.fromUnit = value;
      i += 1;
    } else {
      throw new Error(`unknown option: ${flag}`);
    }
  }
  if (!["install", "status", "uninstall", "print"].includes(out.command)) {
    throw new Error("usage: codex-app-server-unit.mjs install|status|uninstall|print [options]");
  }
  return out;
}

function unitPath() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "systemd", "user", UNIT_NAME);
}

function systemctl(args, { check = true } = {}) {
  const result = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
  if (check && result.status !== 0) {
    throw new Error(`systemctl --user ${args.join(" ")}: ${result.stderr.trim() || result.status}`);
  }
  return result;
}

function gatewayEnvironment(fromUnit) {
  const shown = systemctl(["show", fromUnit, "-p", "Environment"], { check: false });
  const fromUnitEnv = shown.status === 0 ? parseSystemdEnvironment(shown.stdout) : {};
  // A key the gateway unit does not set comes from this shell, as the gateway would inherit it.
  return { ...process.env, ...fromUnitEnv };
}

function resolveBinary(opts) {
  if (opts.codexBin) {
    const binary = path.resolve(opts.codexBin);
    if (!fs.existsSync(binary)) {
      throw new Error(`--codex-bin ${binary} does not exist`);
    }
    return { binary, packageRoot: undefined };
  }
  return resolveManagedCodexBinary();
}

async function waitReady(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/readyz`);
      if (res.ok) {
        return true;
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.command === "uninstall") {
    systemctl(["disable", "--now", UNIT_NAME], { check: false });
    fs.rmSync(unitPath(), { force: true });
    systemctl(["daemon-reload"]);
    console.log(`${UNIT_NAME} removed`);
    return 0;
  }
  if (opts.command === "status") {
    const active = systemctl(["is-active", UNIT_NAME], { check: false }).stdout.trim();
    const ready = await waitReady(opts.port, 1000);
    const installed = fs.existsSync(unitPath());
    // A rebuild can move the managed package; a unit whose binary is gone needs `install` again.
    const execBinary = installed
      ? /^ExecStart=(\S+)/m.exec(fs.readFileSync(unitPath(), "utf8"))?.[1]
      : undefined;
    const binaryOk = execBinary ? fs.existsSync(execBinary) : false;
    console.log(`unit=${installed ? unitPath() : "(not installed)"}`);
    console.log(
      `active=${active || "unknown"} readyz=${ready ? "ok" : "no"} port=${opts.port} binary=${binaryOk ? "present" : "MISSING"}`,
    );
    return active === "active" && ready && binaryOk ? 0 : 1;
  }
  const resolved = resolveBinary(opts);
  const version = execFileSync(resolved.binary, ["--version"], { encoding: "utf8" }).trim();
  const unit = buildCodexAppServerUnit({
    ...resolved,
    port: opts.port,
    slice: opts.slice,
    env: gatewayEnvironment(opts.fromUnit),
  });
  if (opts.command === "print") {
    process.stdout.write(`# ${version}\n${unit}`);
    return 0;
  }
  fs.mkdirSync(path.dirname(unitPath()), { recursive: true });
  fs.writeFileSync(unitPath(), unit);
  systemctl(["daemon-reload"]);
  systemctl(["enable", "--now", UNIT_NAME]);
  const ready = await waitReady(opts.port);
  console.log(
    `${UNIT_NAME} installed: ${version} on ws://127.0.0.1:${opts.port} readyz=${ready ? "ok" : "no"}`,
  );
  return ready ? 0 : 1;
}

function isMain() {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    },
  );
}
