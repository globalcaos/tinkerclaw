// FORK 2026-12-02 (TINKER_UI_DESIGN_BIBLE/bug-log.md `bridge-no-systemd`): can this machine start a
// worker as a systemd user unit?
//
// worker.ts starts every claude worker through `systemd-run --user`. A container, and any other
// machine without systemd, has no such program: each turn died with `spawn systemd-run ENOENT`.
// The answer is `systemd-run` found as an executable on PATH, and a user manager it can reach (FORK
// 2026-12-22: a container that ships the program without the manager failed every turn with "Failed
// to connect to bus"). Read once per gateway process. When it is no, the worker starts claude as a
// direct child on pipes (worker.ts start), no unit exists, and nothing may ask systemd about one.
import fs from "node:fs";
import path from "node:path";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { type BridgeTransport, getBridgeTransport } from "./worker-transport.js";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

/** Where execvp looks when the environment has no PATH at all. */
const DEFAULT_SEARCH_PATH = "/usr/local/bin:/bin:/usr/bin";

/**
 * Is `name` an executable file in one of PATH's directories? A relative entry does not count: the
 * worker is spawned in its chat's workspace, where it names another directory than it does here.
 */
export function isExecutableOnPath(name: string, searchPath: string | undefined): boolean {
  return (searchPath ?? DEFAULT_SEARCH_PATH)
    .split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir))
    .some((dir) => {
      const file = path.join(dir, name);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
}

function isSocket(file: string): boolean {
  try {
    return fs.statSync(file).isSocket();
  } catch {
    return false;
  }
}

/**
 * Can `systemd-run --user` reach a user manager? Measured on systemd 245: with `--pipe` it speaks to
 * the session bus only, without it the manager's own socket is enough. The manager always opens that
 * socket in its runtime dir, beside its bus, which is named `bus`. Any other bus belongs to something
 * else (`dbus-run-session`, a dbus-daemon started by hand in a container) and would refuse the unit.
 */
function hasReachableUserManager(env: NodeJS.ProcessEnv, transport: BridgeTransport): boolean {
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  const address = env.DBUS_SESSION_BUS_ADDRESS?.trim();
  const holdsManager = (dir: string | undefined) =>
    Boolean(dir) && isSocket(path.join(dir ?? "", "systemd", "private"));
  if (transport === "file" && holdsManager(runtimeDir)) {
    return true;
  }
  // As libsystemd looks for the bus: the address when there is one, else the runtime dir.
  const buses = address
    ? [...address.matchAll(/[:,]path=([^,;]+)/g)].map((m) => m[1])
    : runtimeDir
      ? [path.join(runtimeDir, "bus")]
      : [];
  return buses.some(
    (bus) => path.basename(bus) === "bus" && isSocket(bus) && holdsManager(path.dirname(bus)),
  );
}

const NOT_ON_PATH = "systemd-run is not on PATH";
const NO_USER_MANAGER =
  "systemd-run is on PATH, but there is no systemd user manager it can reach (no session bus and manager socket under XDG_RUNTIME_DIR)";

let answers: Partial<Record<BridgeTransport, boolean>> = {};
let obstacle = NOT_ON_PATH;
let directStartWarned = false;

/** Whether workers run as systemd user units here. Looked up once for each transport, then remembered. */
export function canStartSystemdUnit(transport = getBridgeTransport()): boolean {
  const known = answers[transport];
  if (known !== undefined) {
    return known;
  }
  const installed = isExecutableOnPath("systemd-run", process.env.PATH);
  obstacle = installed ? NO_USER_MANAGER : NOT_ON_PATH;
  return (answers[transport] = installed && hasReachableUserManager(process.env, transport));
}

/** Say once per gateway process why there is no unit, and what the install does without. */
export function warnDirectStartOnce(): void {
  if (directStartWarned) {
    return;
  }
  directStartWarned = true;
  log.warn(
    `${obstacle}: claude workers start as direct children of the gateway, on pipes. ` +
      "This install does without a systemd unit per worker, so there is no memory limit or memory accounting per worker, " +
      "no OOM score that makes the kernel take a worker before the gateway, " +
      "no lower CPU weight for one-shot workers, and no worker that survives a gateway restart.",
  );
}

/** Test seam: answer yes or no without touching PATH, for `only` one transport or both; null looks at the machine again. */
export function setSystemdUnitAnswerForTest(value: boolean | null, only?: BridgeTransport): void {
  if (only && value !== null) {
    answers[only] = value;
  } else {
    answers = value === null ? {} : { pipe: value, file: value };
  }
  obstacle = NOT_ON_PATH;
  directStartWarned = false;
}
