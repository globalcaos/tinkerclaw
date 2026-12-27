/**
 * 2026-12-24 (card t-mxx0ssfqazlu s17, review round 3, item 1a): a prompt the prompt ledger hands over as itself never
 * interrupts the running turn. get-reply-run.ts reads the queue mode through ledgerHandoverQueueSettings before it
 * decides to clear the chat's lane and abort the turn; for an armed key `interrupt` must come back as `followup`, and
 * nothing else may change.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  armLedgerHandover,
  disarmLedgerHandover,
  isLedgerHandover,
  ledgerHandoverQueueSettings,
} from "./ledger-handover.js";
import type { QueueSettings } from "./queue.js";

const ARMED = "wake-agent:main:tinker:mxxe6ked-17980852";
const OTHER = "wake-agent:main:tinker:mxey41hh-17980864";

const settings = (mode: QueueSettings["mode"]): QueueSettings => ({
  mode,
  debounceMs: 500,
  cap: 20,
  dropPolicy: "summarize",
});

describe("ledgerHandoverQueueSettings (s17 round 3, item 1a)", () => {
  afterEach(() => {
    disarmLedgerHandover(ARMED);
    disarmLedgerHandover(OTHER);
  });

  it("an armed key in an `interrupt` chat waits as a follow-up; the other settings are kept", () => {
    armLedgerHandover(ARMED);
    const configured = settings("interrupt");

    const resolved = ledgerHandoverQueueSettings(configured, ARMED);

    expect(resolved).toEqual({ ...configured, mode: "followup" });
    // The configured object is not changed for the next prompt.
    expect(configured.mode).toBe("interrupt");
  });

  it("an unarmed key, or no key, keeps `interrupt`", () => {
    armLedgerHandover(ARMED);
    const configured = settings("interrupt");

    expect(ledgerHandoverQueueSettings(configured, OTHER)).toBe(configured);
    expect(ledgerHandoverQueueSettings(configured, undefined)).toBe(configured);
  });

  it.each(["steer", "steer-backlog", "followup", "collect", "queue"] as const)(
    "an armed key in a `%s` chat keeps its mode",
    (mode) => {
      armLedgerHandover(ARMED);
      const configured = settings(mode);

      expect(ledgerHandoverQueueSettings(configured, ARMED)).toBe(configured);
    },
  );

  it("a disarmed key interrupts again", () => {
    armLedgerHandover(ARMED);
    disarmLedgerHandover(ARMED);

    expect(isLedgerHandover(ARMED)).toBe(false);
    expect(ledgerHandoverQueueSettings(settings("interrupt"), ARMED).mode).toBe("interrupt");
  });
});
