import { afterEach, describe, expect, it } from "vitest";
import {
  __setMainSessionRecoveryStateForTest as setState,
  isMainSessionRecoveryPending as pending,
} from "./main-session-restart-recovery.js";

// bug-log `ledger-replayed-ahead-of-recovery` (2026-12-11 17:52): the prompt ledger asks this before it
// sends an owed prompt again. A session recovery has not reached yet must read as pending.
describe("isMainSessionRecoveryPending", () => {
  afterEach(() => setState({ scheduled: false, firstPassEnded: false }));

  it("a session with no verdict is pending while the first pass runs", () => {
    setState({ scheduled: true, firstPassEnded: false, verdicts: { a: "resumed" } });
    expect(pending("last-in-queue")).toBe(true);
    expect(pending("a")).toBe(false);
  });

  it("a failed resume is pending while the first pass runs (the retry is not decided yet)", () => {
    setState({ scheduled: true, firstPassEnded: false, verdicts: { a: "failed" } });
    expect(pending("a")).toBe(true);
  });

  it("nothing is pending once the pass has ended with no retry", () => {
    setState({ scheduled: true, firstPassEnded: true, verdicts: { a: "failed", b: "resumed" } });
    expect(pending("a")).toBe(false);
    expect(pending("b")).toBe(false);
    expect(pending("never-interrupted")).toBe(false);
  });

  it("after the pass, only a failed resume with a retry armed is pending", () => {
    setState({
      scheduled: true,
      firstPassEnded: true,
      retryArmed: true,
      verdicts: { a: "failed", b: "resumed" },
    });
    expect(pending("a")).toBe(true);
    expect(pending("b")).toBe(false);
    expect(pending("never-interrupted")).toBe(false);
  });

  it("a process that never scheduled recovery holds nothing back", () => {
    setState({ scheduled: false, firstPassEnded: false });
    expect(pending("any")).toBe(false);
  });
});
