import { describe, expect, it } from "vitest";
import { matchReplacementEntries } from "./local-model-grounding-supersede.js";
import {
  collectTurnEvidence,
  currentTurnEvidence,
  groundingFallbackText,
  statesSomething,
  ungroundedAfterRetry,
  ungroundedStatus,
} from "./local-model-grounding.js";
import {
  claimsChange,
  isMachinePrompt,
  reportBody,
  resolveLocalAnswerRetryInstruction,
} from "./local-model-scaffold.js";

const call = (id: string, name: string, args: Record<string, unknown>, text = "") => ({
  role: "assistant",
  content: [
    ...(text ? [{ type: "text", text }] : []),
    { type: "toolCall", id, name, arguments: args },
  ],
});
const result = (id: string, name: string, text: string, isError = false) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  isError,
  content: [{ type: "text", text }],
});
const missing =
  '{\n  "status": "error",\n  "tool": "read",\n  "error": "ENOENT: no such file or directory"\n}';

describe("grounding: a reported state needs an observation from the same turn", () => {
  it("flags the third replay: one script read, two missing files, then 'marked done'", () => {
    const e = collectTurnEvidence([
      call("a", "read", { path: "/x/cli/openclaw-ticket.mjs" }),
      result("a", "read", "#!/usr/bin/env node\n/** openclaw-ticket */"),
      call("b", "read", { path: "/x/reports/fore1.md" }),
      result("b", "read", missing),
      call("c", "read", { path: "/x/reports/fore1-timing.md" }),
      result("c", "read", missing),
    ]);
    expect(e).toMatchObject({ observations: 0, failed: 2, sourceReads: 1 });
    expect(
      ungroundedStatus(
        e,
        "The Fore1 timing report is finished and proven, and the step is marked done.",
      ),
    ).toBe("answer");
  });

  it("flags the fourth replay: narration says another agent agrees, both reads are script source", () => {
    const e = collectTurnEvidence([
      call(
        "a",
        "read",
        { path: "/x/cli/openclaw-ticket.mjs" },
        "Asking Astra for the cause order before I move it.",
      ),
      result("a", "read", "#!/usr/bin/env node"),
      call(
        "b",
        "read",
        { file_path: "/x/cli/openclaw-ticket.mjs" },
        "Astra agrees: first ask the Fore1 worker what it finished.",
      ),
      result("b", "read", "#!/usr/bin/env node"),
    ]);
    expect(ungroundedStatus(e, "Nothing else to add.", false)).toBe("narration");
    expect(
      ungroundedStatus(e, "SV2 readiness is parked at 17:30. The worker is live.", false),
    ).toBe("answer");
  });

  it("flags a status report with no tool call only when a job wrote the prompt", () => {
    const none = collectTurnEvidence([]);
    const body = "Fore1 is proven: the report exists on the Pi.";
    expect(ungroundedStatus(none, body, true)).toBe("answer");
    expect(ungroundedStatus(none, body, false)).toBeNull();
  });

  it("lets a state through once any real observation backs the turn", () => {
    const e = collectTurnEvidence([
      call("a", "exec", { command: "node openclaw-ticket.mjs card show t-1" }),
      result("a", "exec", '{"steps":[{"id":"s1","state":"parked"}]}'),
    ]);
    expect(e.observations).toBe(1);
    expect(ungroundedStatus(e, "Step s1 is parked until 17:30.", false)).toBeNull();
    const doc = collectTurnEvidence([
      call("b", "read", { path: "/x/skills/orbismove/SKILL.md" }),
      result("b", "read", "ports 8096 (lab)"),
    ]);
    expect(ungroundedStatus(doc, "The lab panel is running on port 8096.", false)).toBeNull();
  });

  it("leaves answers that report no state alone, even with no tools", () => {
    for (const body of [
      "A watt is power, one joule per second. A watt-hour is energy.",
      "Your first message asked how much memory is free: 5 GB of 15 GB.",
      "17 % of 640 = 108.8; 23 % of 480 = 110.4. So 23 % of 480 is bigger.",
      "Subject: Delivery date for order 4512. Not sent: draft only.",
    ]) {
      expect(statesSomething(body)).toBe(false);
      expect(ungroundedStatus(collectTurnEvidence([]), body, true)).toBeNull();
    }
  });

  it("cuts the turn at the prompt, and gives up when the index does not land on one", () => {
    const snapshot = [
      { role: "user", content: "old" },
      result("z", "exec", "old output"),
      { role: "user", content: "new" },
    ];
    expect(
      currentTurnEvidence({ messagesSnapshot: snapshot, currentAttemptMessageStart: 2 }),
    ).toMatchObject({
      observations: 0,
    });
    expect(
      currentTurnEvidence({ messagesSnapshot: snapshot, currentAttemptMessageStart: 1 }),
    ).toBeUndefined();
    expect(currentTurnEvidence({ messagesSnapshot: snapshot })).toBeUndefined();
  });

  it("asks for an honest rewrite through the retry hook", () => {
    const base = {
      model: { api: "ollama", params: { num_ctx: 262144 } },
      prompt: "[Sun 2026-12-20 17:33 GMT+1] stuck sweep: 0 to check, 1 dropped",
      assistantTexts: [] as string[],
      toolCount: 2,
      aborted: false,
      timedOut: false,
      stopReason: "stop",
      hadPotentialSideEffects: false,
      sentViaMessagingTool: false,
    };
    const finalText =
      "**Jarvis:** *All quiet, sir.*\n\nSV2 readiness is parked at 17:30. The worker is live.";
    const turnEvidence = collectTurnEvidence([
      call("a", "read", { path: "/x/openclaw-ticket.mjs" }),
      result("a", "read", "#!/usr/bin/env node"),
    ]);
    expect(resolveLocalAnswerRetryInstruction({ ...base, finalText, turnEvidence })?.reason).toBe(
      "unchecked-status",
    );
    expect(resolveLocalAnswerRetryInstruction({ ...base, finalText })).toBeNull();
  });
});

describe("after the one retry: code answers when the status is still unsupported", () => {
  const firstTurn = collectTurnEvidence([
    call("a", "read", { path: "/x/cli/openclaw-ticket.mjs" }),
    result("a", "read", "#!/usr/bin/env node\n/** ticket */"),
  ]);
  const retryTurn = collectTurnEvidence([
    call("b", "read", { path: "/x/cli/openclaw-ticket.mjs" }),
    result("b", "read", "#!/usr/bin/env node"),
    call("c", "read", { path: "/x/data/report-08.md" }),
    result("c", "read", missing),
  ]);

  it("flags the fifth replay's retry: a new status after a source read and a missing file", () => {
    const body =
      "I could not verify the time I quoted. The Fore1 timing test is running, and the step is now waiting for the report.";
    expect(ungroundedAfterRetry([firstTurn, retryTurn], body, false)).toBe(true);
  });

  it("passes an honest retry that states no status", () => {
    const body = "I could not check the current status: the report file was not found.";
    expect(ungroundedAfterRetry([firstTurn, retryTurn], body, false)).toBe(false);
  });

  it("passes when the first attempt observed something", () => {
    const seen = collectTurnEvidence([
      call("d", "exec", { command: "systemctl --user is-active sv2" }),
      result("d", "exec", "active"),
    ]);
    expect(ungroundedAfterRetry([seen, retryTurn], "The worker is running.", false)).toBe(false);
  });

  it("names each distinct tool and outcome in the code answer", () => {
    const text = groundingFallbackText([firstTurn, retryTurn]);
    expect(text).toContain("I could not check the current status");
    expect(text).toContain("read `/x/cli/openclaw-ticket.mjs`: is program source");
    expect(text).toContain("read `/x/data/report-08.md`: failed or was not found");
    expect(text.match(/openclaw-ticket\.mjs/g)).toHaveLength(1);
  });

  it("says so when no tool was called", () => {
    expect(groundingFallbackText([collectTurnEvidence([])])).toContain("I made no tool call");
  });
});

describe("superseding the run's own answers in the transcript", () => {
  const msg = (text: string) => ({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "x" },
      { type: "text", text },
    ],
  });
  const branch = [
    { id: "u1", type: "message", message: { role: "user", content: "sweep" } },
    { id: "a1", type: "message", message: msg("Step moved to 18:30.") },
    { id: "u2", type: "message", message: { role: "user", content: "retry" } },
    { id: "a2", type: "message", message: msg("Recording runs until 21:30.") },
  ];

  it("matches each answer by its exact text and keeps non-text blocks", () => {
    const out = matchReplacementEntries(branch, [
      { visibleText: "Recording runs until 21:30.", newText: "CODE" },
      { visibleText: "Step moved to 18:30.", newText: "WITHDRAWN" },
    ]);
    expect(out.map((o) => o.entryId)).toEqual(["a2", "a1"]);
    const content = out[0].message.content as Array<{ type: string; text?: string }>;
    expect(content.map((b) => b.type)).toEqual(["thinking", "text"]);
    expect(content[1].text).toBe("CODE");
  });

  it("matches nothing for text the run did not write", () => {
    expect(matchReplacementEntries(branch, [{ visibleText: "other", newText: "x" }])).toEqual([]);
  });
});

describe("change words: writing text is not a change", () => {
  it("passes fresh turn 10: a draft written in the chat and not sent", () => {
    const text =
      "**Jarvis:** *The same three, sir.*\n\n- the two-sentence note for the supplier on order 4512 is written but **not sent**.";
    expect(claimsChange(text)).toBe(false);
  });
  it("still flags a read-only turn that says the step was marked done", () => {
    expect(claimsChange("The report is proven and the step is marked done.")).toBe(true);
  });
});

describe("a typed prompt answered from knowledge", () => {
  const ask = (prompt: string, text: string) =>
    resolveLocalAnswerRetryInstruction({
      model: { api: "ollama", params: { num_ctx: 262144 } },
      prompt: `[Mon 2026-12-21 01:15 GMT+1] ${prompt}`,
      assistantTexts: [text],
      finalText: text,
      toolCount: 0,
      aborted: false,
      timedOut: false,
      stopReason: "stop",
      hadPotentialSideEffects: false,
      sentViaMessagingTool: false,
      turnEvidence: collectTurnEvidence([]),
    } as Parameters<typeof resolveLocalAnswerRetryInstruction>[0])?.reason ?? null;

  it("leaves a definition, a translation and a requested text alone", () => {
    expect(
      ask(
        "Different subject: in two sentences, what is the difference between a watt and a watt-hour?",
        "A watt is a unit of power. A watt-hour is a unit of energy; it tells you how much work was done, not how fast.",
      ),
    ).toBeNull();
    expect(
      ask(
        "Write a WhatsApp for a colleague: the forklift is fixed and the pallets are still missing.",
        "The forklift is fixed but the pallets are still missing.",
      ),
    ).toBeNull();
  });
  it("still judges the same words when a job wrote the prompt", () => {
    expect(ask("⟦AGENT:⏰ Reminder⟧ stuck sweep: 1 to check", "The Fore1 run is live.")).toBe(
      "unchecked-status",
    );
  });
  it("still flags a claimed act the prompt did not supply", () => {
    expect(claimsChange("The message was sent to the group.", "Send it to the group.")).toBe(true);
    expect(claimsChange("Yes, it was sent an hour ago.", "Has it gone out? Was it sent?")).toBe(
      true,
    );
  });
  it("knows a job's prompt behind the per-turn blocks", () => {
    expect(isMachinePrompt("## Humor\n\n[Sun 2026-12-20 17:33 GMT+1] ⟦AGENT:⏰ Reminder⟧ x")).toBe(
      true,
    );
    expect(isMachinePrompt("[Sun 2026-12-20 17:33 GMT+1] [System] The gateway was restarted")).toBe(
      true,
    );
    expect(isMachinePrompt("[Sun 2026-12-20 17:33 GMT+1] is the VM running?")).toBe(false);
  });
});

describe("text that is not a status report", () => {
  it("passes a quoted draft with a condition, and a true 'nothing was sent'", () => {
    expect(
      statesSomething(
        reportBody(
          "**Draft, not sent:**\n\n> Could you confirm the delivery date? A rough date is enough if the exact one is not fixed yet. The pallets are still missing.\n\nNothing was sent.",
        ),
      ),
    ).toBe(false);
  });
  it("passes an unquoted condition and a question", () => {
    expect(statesSomething("Tell us once the order is ready.")).toBe(false);
    expect(statesSomething("Can you say whether it is done? Is the order ready?")).toBe(false);
  });
  it("still flags a status next to a condition", () => {
    expect(statesSomething("If you ask me, the worker is running.")).toBe(true);
    expect(statesSomething("The run is live and I report when it ends.")).toBe(true);
    expect(statesSomething("The server is not running.")).toBe(true);
  });
  it("names the replaced text on the rewritten row, for an open page", () => {
    const [hit] = matchReplacementEntries(
      [
        {
          id: "a",
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "Old status." }] },
        },
      ],
      [{ visibleText: "Old status.", newText: "New" }],
    );
    expect(hit.message.supersedes).toEqual(["Old status."]);
  });
});
