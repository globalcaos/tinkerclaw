import { describe, expect, it } from "vitest";
import { compilePolicy } from "../src/policy.js";
import { evaluateRules, OWNER_OPENED_RULES } from "../src/rules.js";

describe("owner-opened rules (2026-11-26)", () => {
  const live = compilePolicy({
    mode: "enforce",
    v31Enforcing: true,
    now: 0,
    opened: OWNER_OPENED_RULES,
  });

  it("the live policy keeps the opened rules as observe-only rows", () => {
    for (const id of OWNER_OPENED_RULES) {
      const rows = live.rules.filter((r) => r.id === id);
      expect(rows.length, id).toBeGreaterThan(0);
      expect(
        rows.every((r) => r.enforce === false),
        id,
      ).toBe(true);
    }
  });

  it("the catastrophic rules stay enforced", () => {
    for (const id of ["FS_FORMAT", "FS_DD_DEVICE", "SQL_DROP", "GIT_FORCE_PUSH_MAIN"]) {
      expect(
        live.rules.some((r) => r.id === id && r.enforce),
        id,
      ).toBe(true);
    }
  });

  it("the gateway floor skips an opened rule but still holds a closed one", () => {
    const opened = { enforcedOnly: true, opened: OWNER_OPENED_RULES };
    expect(evaluateRules("Bash", "rm -rf /home/u/old", opened).decision).toBe("allow");
    expect(evaluateRules("Bash", "mkfs.ext4 /dev/sda1", opened).decision).toBe("hard_block");
  });

  it("without the set, the rule library is unchanged", () => {
    expect(evaluateRules("Bash", "rm -rf /home/u/old", { enforcedOnly: true }).decision).toBe(
      "hard_block",
    );
  });
});
