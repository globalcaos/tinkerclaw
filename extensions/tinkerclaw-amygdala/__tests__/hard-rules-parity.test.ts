import { describe, expect, it } from "vitest";
import {
  evaluateAegisEnforced,
  OWNER_OPENED_RULES as OPENED_IN_PROCESS,
  serializeAegisRules,
} from "../../tinkerclaw-learned-intuition/src/rule-based-gate.js";
import { OWNER_OPENED_RULES, serializeRules } from "../src/rules.js";

// One amygdala (2026-10-15): the hook that blocks Claude workers reads src/rules.ts. The older in-process veto in
// tinkerclaw-learned-intuition still reads its own list; this test fails the moment the two drift apart.
// CREDENTIAL_FILE_PRINTED is a v2-only tightening (authorized 2026-09-29). One id can carry several patterns, so the
// lists are compared pattern by pattern, never by id alone.
// GUARD_SELF_ANSWER is a v2-only tightening too (2026-11-13: the agent must not answer the guard's question itself).
// GUARD_OWN_LIST_WRITE is a v2-only tightening (2026-11-16: the agent must not write the list of its own files).
// SECRET_STORE_PRINTED, SECRET_READ_BY_PROGRAM and CLI_TOKEN_PRINTED are v2-only tightenings (2026-11-20: credential
// files are read only by the code that already uses them).
// FILE_EMPTIED_BEFORE_READ is a v2-only tightening (2026-11-22: a file opened for writing before the same statement
// reads it is empty when it is read).
// NOCLOBBER_COPY_AS_BASE is a v2-only tightening (2026-11-22: a copy that cp -n kept because it already existed is not
// the file as it is now, so building on it and writing the result back puts an older version back).
// SERVICE_ENV_PRINTED is a v2-only tightening (2026-11-23: the gateway's systemd unit holds its provider keys, and two
// scheduled jobs printed them with systemctl).
const V2_ONLY = new Set([
  "CREDENTIAL_FILE_PRINTED",
  "GUARD_SELF_ANSWER",
  "GUARD_OWN_LIST_WRITE",
  "SECRET_STORE_PRINTED",
  "SECRET_READ_BY_PROGRAM",
  "CLI_TOKEN_PRINTED",
  "FILE_EMPTIED_BEFORE_READ",
  "NOCLOBBER_COPY_AS_BASE",
  "SERVICE_ENV_PRINTED",
]);

type R = {
  id: string;
  source: string;
  flags?: string;
  scope?: string;
  enforce?: boolean;
  ownerIntent?: string;
};
// SECRET_UNREQUESTED only observes since 2026-11-05 (the owner's order). The older list still marks it enforced, and nothing
// there acts on it: the in-process check skips every rule that needs the owner's words.
const OBSERVES_HERE = new Set(["SECRET_UNREQUESTED"]);
const key = (r: R): string =>
  JSON.stringify([
    r.id,
    r.source,
    r.flags ?? "",
    r.scope ?? "",
    OBSERVES_HERE.has(r.id) ? null : (r.enforce ?? false),
    r.ownerIntent ?? null,
  ]);

describe("hard rules: one list in practice", () => {
  it("rules.ts holds exactly the v3.1 patterns, plus the v2-only tightenings", () => {
    const v31 = (serializeAegisRules() as R[]).map(key).sort();
    const ours = (serializeRules() as R[])
      .filter((r) => !V2_ONLY.has(r.id))
      .map(key)
      .sort();
    expect(ours).toEqual(v31);
  });

  it("a rule the owner opened is open in the in-process check too, and the closed ones stay closed", () => {
    expect([...OPENED_IN_PROCESS].sort()).toEqual([...OWNER_OPENED_RULES].sort());
    const live = (cmd: string): string =>
      evaluateAegisEnforced("exec", JSON.stringify({ command: cmd }), OPENED_IN_PROCESS).decision;
    expect(live("ssh box 'rm -rf /srv/old-demo'")).toBe("allow");
    expect(live("mkfs.ext4 /dev/sdz1")).toBe("hard_block");
    expect(live("git push --force origin main")).toBe("hard_block");
  });
});
