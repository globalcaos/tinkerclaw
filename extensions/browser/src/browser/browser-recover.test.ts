import { describe, expect, it } from "vitest";
import {
  browserRecoverDelayMs,
  classifyBrowserFailure,
  decideBrowserRecovery,
  formatBrowserRecoverLine,
  isRepeatSafeChromeMcpTool,
} from "./browser-recover.js";
import { BrowserProfileUnavailableError, BrowserTabNotFoundError } from "./errors.js";

describe("classifyBrowserFailure", () => {
  it.each([
    [
      new Error('Chrome MCP "take_snapshot" timed out after 20000ms. Session reset for reconnect.'),
      "timeout",
    ],
    [new Error("timed out"), "timeout"],
    [new Error("MCP error -32000: Connection closed"), "transport_closed"],
    [new Error("connection reset"), "transport_closed"],
    [new Error("extension disconnected"), "transport_closed"],
    [new Error("Target closed"), "transport_closed"],
    [
      new BrowserProfileUnavailableError("Chrome MCP existing-session attach failed"),
      "connect_failed",
    ],
    [new Error("connect ECONNREFUSED 127.0.0.1:18792"), "connect_failed"],
    [new BrowserTabNotFoundError(), "stale_target"],
    [new Error("No page found with id 7"), "stale_target"],
    [Object.assign(new Error("This operation was aborted"), { name: "AbortError" }), "aborted"],
    [new Error("Element with uid 3_4 not found"), "tool_error"],
    [new Error("ReferenceError: foo is not defined"), "tool_error"],
  ])("classifies %s as %s", (err, kind) => {
    expect(classifyBrowserFailure(err)).toBe(kind);
  });
});

describe("decideBrowserRecovery", () => {
  it("retries any transient failure in the attach phase, even for a click", () => {
    expect(
      decideBrowserRecovery({ kind: "connect_failed", phase: "attach", tool: "click", attempt: 1 }),
    ).toBe("retry");
    expect(
      decideBrowserRecovery({
        kind: "timeout",
        phase: "attach",
        tool: "evaluate_script",
        attempt: 2,
      }),
    ).toBe("retry");
  });

  it("retries a read-only tool after it was sent", () => {
    expect(
      decideBrowserRecovery({
        kind: "transport_closed",
        phase: "call",
        tool: "take_snapshot",
        attempt: 1,
      }),
    ).toBe("retry");
  });

  it("never repeats an action that may already have acted on the page", () => {
    for (const tool of [
      "click",
      "fill",
      "evaluate_script",
      "press_key",
      "navigate_page",
      "new_page",
      "upload_file",
    ]) {
      expect(decideBrowserRecovery({ kind: "timeout", phase: "call", tool, attempt: 1 })).toBe(
        "not_repeated",
      );
    }
  });

  it("repeats an evaluate the caller marked read-only", () => {
    expect(
      decideBrowserRecovery({
        kind: "timeout",
        phase: "call",
        tool: "evaluate_script",
        repeatSafe: true,
        attempt: 1,
      }),
    ).toBe("retry");
  });

  it("gives up on permanent failures and when attempts run out", () => {
    expect(
      decideBrowserRecovery({
        kind: "tool_error",
        phase: "call",
        tool: "take_snapshot",
        attempt: 1,
      }),
    ).toBe("give_up");
    expect(
      decideBrowserRecovery({ kind: "aborted", phase: "attach", tool: "list_pages", attempt: 1 }),
    ).toBe("give_up");
    expect(
      decideBrowserRecovery({
        kind: "stale_target",
        phase: "call",
        tool: "take_snapshot",
        attempt: 1,
      }),
    ).toBe("give_up");
    expect(
      decideBrowserRecovery({ kind: "timeout", phase: "call", tool: "list_pages", attempt: 3 }),
    ).toBe("give_up");
  });
});

describe("helpers", () => {
  it("lists only read-only tools as repeat-safe", () => {
    expect(isRepeatSafeChromeMcpTool("list_pages")).toBe(true);
    expect(isRepeatSafeChromeMcpTool("take_screenshot")).toBe(true);
    expect(isRepeatSafeChromeMcpTool("click")).toBe(false);
    expect(isRepeatSafeChromeMcpTool("evaluate_script")).toBe(false);
  });

  it("backs off between attempts", () => {
    expect(browserRecoverDelayMs(1)).toBeLessThan(browserRecoverDelayMs(2));
    expect(browserRecoverDelayMs(9)).toBe(browserRecoverDelayMs(2));
  });

  it("formats one greppable line with kind, attempt, action, source and outcome", () => {
    const line = formatBrowserRecoverLine({
      kind: "timeout",
      attempt: 1,
      maxAttempts: 3,
      action: "take_snapshot",
      source: "snapshot",
      profile: "chrome-relay",
      phase: "call",
      outcome: "retry",
      delayMs: 400,
      ms: 20001,
      error: new Error("timed out\nafter 20000ms"),
    });
    expect(line).toBe(
      '[browser-recover] kind=timeout attempt=1/3 action=take_snapshot source=snapshot profile=chrome-relay phase=call outcome=retry delayMs=400 ms=20001 err="timed out after 20000ms"',
    );
  });
});
