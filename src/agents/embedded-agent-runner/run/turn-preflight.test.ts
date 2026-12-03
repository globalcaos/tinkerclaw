import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  notePreReplyAck,
  notePreReplyPlaced,
  notePreReplyStage,
  resetPreReplyStagesForTest,
} from "../../../auto-reply/reply/pre-reply-stage.js";
import { resetAgentRunContextForTest } from "../../../infra/agent-events.js";
import { log } from "../logger.js";
import { notePreflightModelStart, resetTurnPreflightForTest } from "./turn-preflight.js";
import { markSpan, turnSpan, turnSpanSync } from "./turn-span.js";

vi.mock("../../../infra/events/emit.js", () => ({ emitEvent: () => {} }));

const SESSION = "agent:main:tinker:fixture";
const RUN = "preflight-fixture-1";
const T0 = Date.parse("2026-11-29T09:00:00.000Z");
let lines: string[] = [];

function at(ms: number): number {
  vi.setSystemTime(T0 + ms);
  return T0 + ms;
}

function preflightLines(): string[] {
  return lines.filter((line) => line.startsWith("[turn-preflight] "));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
  resetPreReplyStagesForTest();
  resetTurnPreflightForTest();
  lines = [];
  vi.spyOn(log, "info").mockImplementation((message: string) => {
    lines.push(message);
  });
});

afterEach(() => {
  resetPreReplyStagesForTest();
  resetTurnPreflightForTest();
  resetAgentRunContextForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("turn pre-flight summary", () => {
  it("writes one line at the first model call: total from the ack, the three largest leaves, the unnamed rest", async () => {
    at(1_000);
    notePreReplyAck(RUN, SESSION);
    notePreReplyStage(SESSION, "config", at(1_100), RUN); // pre:ack 100
    notePreReplyStage(SESSION, "session-init", at(1_200), RUN); // pre:config 100
    notePreReplyStage(SESSION, "directives", at(2_400), RUN); // pre:session-init 1200
    notePreReplyStage(SESSION, "prepare-run", at(2_900), RUN); // pre:directives 500
    at(3_000);
    notePreReplyPlaced(RUN); // pre:prepare-run 100

    await turnSpan(RUN, "sandbox", async () => {
      at(3_010);
    });
    // A parent whose time is its children's: ranked by the children, never beside them.
    turnSpanSync(RUN, "tools-build", () => {
      turnSpanSync(RUN, "tools-wrap", () => {
        at(3_810);
        markSpan(RUN, "wrap-openclaw-tools", 800);
        at(3_820);
      });
      at(3_830);
    });
    at(4_830); // 1 s that no span covers
    await turnSpan(RUN, "bootstrap-routing", async () => {
      at(5_530);
    });
    expect(preflightLines()).toEqual([]);

    at(6_000);
    notePreflightModelStart(RUN);
    notePreflightModelStart(RUN);

    expect(preflightLines()).toEqual([
      `[turn-preflight] runId=${RUN} totalMs=5000 top=pre:session-init:1200,wrap-openclaw-tools:800,bootstrap-routing:700 unnamedMs=1470 spans=10`,
    ]);
  });

  it("never ranks an aggregate markSpan beside the steps it sums (tools-wrap over wrap-*)", () => {
    at(1_000);
    notePreReplyAck(RUN, SESSION);
    at(1_050);
    notePreReplyPlaced(RUN);
    // The production shape (pi-tools.ts): steps marked as they end, then their sum, all inside tools-build.
    turnSpanSync(RUN, "tools-build", () => {
      at(1_950);
      markSpan(RUN, "wrap-openclaw-tools", 900);
      at(2_000);
      markSpan(RUN, "wrap-hooks", 50);
      markSpan(RUN, "tools-wrap", 950, undefined, true);
    });
    at(2_100);
    notePreflightModelStart(RUN);
    expect(preflightLines()).toEqual([
      `[turn-preflight] runId=${RUN} totalMs=1100 top=wrap-openclaw-tools:900,pre:ack:50,wrap-hooks:50 unnamedMs=100 spans=5`,
    ]);
  });

  it("starts at the first span when no ack was recorded, and writes nothing for a run with no spans", async () => {
    at(500);
    await turnSpan("side-run", "skills-load", async () => {
      at(900);
    });
    at(1_000);
    notePreflightModelStart("side-run");
    notePreflightModelStart("never-spanned");
    expect(preflightLines()).toEqual([
      "[turn-preflight] runId=side-run totalMs=500 top=skills-load:400 unnamedMs=100 spans=1",
    ]);
  });
});
