// programs.mjs — every program this skill starts is started in this file, one function per job.
//
// The other scripts call these functions and start nothing themselves. Each program gets a fixed list of
// arguments and is started directly, never through a shell:
//   gh                        one GET for a repo's referrers, signed by gh with the login it already has
//   secret-tool or security   read, store and clear one entry in your OS keychain
//   the gateway CLI           one control-panel.record call per point, only for `build-history.mjs --yes`

import { execFileSync } from "node:child_process";

const ON_MAC = process.platform === "darwin";
const QUIET = { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] };

export const KC_SERVICE = "backlinks-sh";
export const KC_ACCOUNT = "api-key";
export const KC_BIN = ON_MAC ? "security" : "secret-tool";

/** The referrer list of "owner/repo" as JSON text. The caller has checked the name. */
export function githubReferrers(repo) {
  const endpoint = "repos/" + repo + "/traffic/popular/referrers";
  return execFileSync("gh", ["api", endpoint], { encoding: "utf8" });
}

/** Send one dated point to the control-panel store. `params` is the JSON text of { id, value, ts }. */
export function recordPoint(cli, params) {
  execFileSync(cli, ["gateway", "call", "control-panel.record", "--params", params], {
    encoding: "utf8",
  });
}

/** The stored key, or null: tool absent, keychain locked and no entry all mean "not found". */
export function kcGet() {
  const mac = ["find-generic-password", "-s", KC_SERVICE, "-a", KC_ACCOUNT, "-w"];
  const linux = ["lookup", "service", KC_SERVICE, "account", KC_ACCOUNT];
  try {
    return execFileSync(KC_BIN, ON_MAC ? mac : linux, QUIET).trim() || null;
  } catch {
    return null;
  }
}

/** Store the key. It reaches the keychain tool on stdin, so it never shows up in `ps`. */
export function kcSet(key) {
  try {
    if (ON_MAC) {
      // `security -i` reads the command from stdin and splits it like a shell does, hence the quotes.
      const quoted = '"' + String(key).replace(/([\\"])/g, "\\$1") + '"';
      const command = [
        "add-generic-password",
        "-U",
        "-s",
        KC_SERVICE,
        "-a",
        KC_ACCOUNT,
        "-w",
        quoted,
      ];
      execFileSync("security", ["-i"], { ...QUIET, input: command.join(" ") + "\n" });
      // It exits 0 even when the command inside failed, so read the entry back.
      return kcGet() === key;
    }
    const label = "--label=backlinks.sh API key";
    const args = ["store", label, "service", KC_SERVICE, "account", KC_ACCOUNT];
    execFileSync("secret-tool", args, { ...QUIET, input: key });
    return true;
  } catch {
    return false;
  }
}

export function kcDelete() {
  const mac = ["delete-generic-password", "-s", KC_SERVICE, "-a", KC_ACCOUNT];
  const linux = ["clear", "service", KC_SERVICE, "account", KC_ACCOUNT];
  try {
    execFileSync(KC_BIN, ON_MAC ? mac : linux, QUIET);
    return true;
  } catch {
    return false;
  }
}
