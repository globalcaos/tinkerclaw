import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-23 (bug-log `stop-does-not-reach-claude`). On pipes the child of the gateway is `systemd-run`: it waits for its
// unit, and a signal ends it alone. A Stop, an eviction and the end of the gateway only did that, and claude went on with its
// turn. Here everything is a real process: systemd-run, systemctl and claude are small shell scripts on PATH.

vi.mock("./moral-code-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./moral-code-delivery.js")>()),
  resolveCorePluginDir: () => "/nonexistent/tinkerclaw-core-fixture",
  readMaterializedMoralCode: () => "",
}));

vi.mock("./prompt-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prompt-loader.js")>()),
  loadPromptFile: () => "",
}));

vi.mock("./worker-mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-mcp.js")>()),
  workerMcpForSpawn: async () => ({ ok: false, reason: "test" }),
}));

import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import { SessionWorkerPool } from "./worker-pool.js";
import { setBridgeTransport } from "./worker-transport.js";

/** The unit is a process group of its own with the client's stdio. Its name stands in `units/` from its start to its end. */
const SYSTEMD_RUN = `#!/bin/bash
for a in "$@"; do case $a in --unit=*) unit=\${a#*=}; shift;; --*) shift;; *) break;; esac; done
exec 3<&0; mkdir -p "$XDG_RUNTIME_DIR/units"
setsid "$@" <&3 3<&- & echo $! > "$XDG_RUNTIME_DIR/units/$unit"
wait $!; code=$?; rm -f "$XDG_RUNTIME_DIR/units/$unit"; exit $code
`;
const SYSTEMCTL = `#!/bin/bash
shift; [ "$1" = kill ] || exit 0
pid=$(cat "$XDG_RUNTIME_DIR/units/$3" 2>/dev/null) || exit 1
kill "-\${2#--signal=SIG}" "-$pid"
`;
/** A turn of many small steps. The file \`steps\` shows how far it has come, whether or not somebody listens. */
const CLAUDE = `#!/bin/bash
trap 'exit 143' TERM; trap '' PIPE; read -r prompt
echo '{"type":"system","subtype":"init","session_id":"s-1"}'
for i in $(seq 1 100); do sleep 0.05; echo $i >> "$(dirname "$0")/steps"; done
echo '{"type":"result","subtype":"success","session_id":"s-1","is_error":false,"result":"done"}'
`;

let dir: string;
let pool: SessionWorkerPool;
const steps = () => {
  const file = path.join(dir, "steps");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").length - 1 : 0;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-pipe-stop-"));
  const scripts = { "systemd-run": SYSTEMD_RUN, systemctl: SYSTEMCTL, claude: CLAUDE };
  for (const [name, text] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
  }
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
  vi.stubEnv("XDG_RUNTIME_DIR", dir);
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SEATS", path.join(dir, "claude-seats.json"));
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(dir, "session-map.json"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  vi.stubEnv("HOME", dir);
  // With one of them the worker starts through a shell, and only the real systemd-run undoes the `$$` in its line.
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", undefined);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
  setSystemdUnitAnswerForTest(true);
  setBridgeTransport("pipe");
  pool = new SessionWorkerPool({ sweepIntervalMs: 0 });
});

afterEach(() => {
  pool.killAll();
  const units = path.join(dir, "units");
  for (const unit of fs.existsSync(units) ? fs.readdirSync(units) : []) {
    try {
      process.kill(-Number(fs.readFileSync(path.join(units, unit), "utf8")), "SIGKILL");
    } catch {
      /* it has ended */
    }
  }
  setSystemdUnitAnswerForTest(null);
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A chat's claude is in the middle of its turn. */
async function atWork(signal?: AbortSignal) {
  const worker = pool.getOrCreate({
    sessionKey: "tinker-sp-pipe",
    openclawSessionKey: "agent:main:tinker:x",
    cwd: dir,
    binary: path.join(dir, "claude"),
    model: "claude-haiku-4-5",
  });
  const turn = worker.send({ userText: "go", signal });
  turn.catch(() => undefined);
  await vi.waitFor(() => expect(steps()).toBeGreaterThan(2), { timeout: 10_000 });
  return { worker, turn };
}

/** Nothing of the turn happens any more. */
async function expectNoFurtherStep(): Promise<void> {
  const before = steps();
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(steps()).toBeLessThanOrEqual(before + 1); // the one it was at
}

describe("a claude on pipes that is told to go", () => {
  it("ends with a Stop, and its turn as stopped by the user", async () => {
    const run = new AbortController();
    const { worker, turn } = await atWork(run.signal);
    run.abort(new Error("stopped by the user"));
    await expect(turn).rejects.toThrow(
      /\(code=null signal=SIGTERM reason=\[Error: stopped by the user\]\)/,
    );
    expect(worker.isAlive()).toBe(false);
    await expectNoFurtherStep();
  });

  it("keeps the reason of its end when it has to be ended by force", async () => {
    const hangs = CLAUDE.replace("'exit 143' TERM", "'' TERM");
    fs.writeFileSync(path.join(dir, "claude"), hangs, { mode: 0o755 });
    const { worker, turn } = await atWork();
    worker.kill("SIGTERM", "evicted");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(worker.isAlive()).toBe(true);
    worker.kill("SIGKILL");
    await expect(turn).rejects.toThrow(/\(code=null signal=SIGTERM reason=\[evicted\]\)/);
    await expectNoFurtherStep();
  });

  it("ends when the gateway does, and its turn at once", async () => {
    const { turn } = await atWork();
    pool.killAll({ keepFileWorkers: true }); // as at SIGTERM
    await expect(turn).rejects.toThrow(/signal=SIGTERM reason=\[gateway shutdown\]\)/);

    await expectNoFurtherStep();
  });
});
