import { describe, expect, it } from "vitest";
import {
  checkLocalAnswer,
  claimsChange,
  isScaffoldedLocalModel,
  LEAN_ANSWER_CONTRACT,
  latestOwnerText,
  leanContextFiles,
  leanReasoningMode,
  leanHistoryTurns,
  leanSkillsPrompt,
  narratedActionCount,
  resolveLocalAnswerRetryInstruction,
  usesLeanContext,
} from "./local-model-scaffold.js";

const ollama = { api: "ollama", params: { num_ctx: 262144 } };

describe("lean profile", () => {
  it("applies to Ollama models unless opted out", () => {
    for (const on of [isScaffoldedLocalModel, usesLeanContext]) {
      expect(on(ollama)).toBe(true);
      expect(on({ api: "anthropic-messages" })).toBe(false);
      expect(on(undefined)).toBe(false);
    }
  });

  it("switches the context and the answer scaffold apart", () => {
    const fullContext = { api: "ollama", params: { leanContext: false } };
    expect(usesLeanContext(fullContext)).toBe(false);
    expect(isScaffoldedLocalModel(fullContext)).toBe(true);
    const bare = { api: "ollama", params: { answerScaffold: false } };
    expect(usesLeanContext(bare)).toBe(true);
    expect(isScaffoldedLocalModel(bare)).toBe(false);
  });

  it("keeps the red-line files and drops the heavy ones", () => {
    const files = ["AGENTS.md", "TOOLS.md", "IDENTITY.md", "SOUL.md", "USER.md"].map((n) => ({
      path: `/w/${n}`,
      content: "",
    }));
    expect(leanContextFiles(files).map((f) => f.path)).toEqual([
      "/w/AGENTS.md",
      "/w/SOUL.md",
      "/w/USER.md",
    ]);
  });

  it("caps history turns", () => {
    expect(leanHistoryTurns(undefined)).toBe(8);
    expect(leanHistoryTurns(3)).toBe(3);
    expect(leanHistoryTurns(50)).toBe(8);
  });
});

describe("checkLocalAnswer on real ORBIS turns (2026-12-19)", () => {
  it("reads the owner's words after the last timestamp", () => {
    expect(latestOwnerText('Sender {"x":1}\n\n[Sat 2026-12-19 15:48 GMT+1] keep going')).toBe(
      "keep going",
    );
  });

  it("flags keep going answered with a metaphor and no work", () => {
    const v = checkLocalAnswer({
      prompt: "[Sat 2026-12-19 15:48 GMT+1] keep going",
      text: "**Jarvis:** *A restarted machine is like a guest who finally takes the letter from the door.*\n\nThe PLC tool ticket is back on the board.",
      toolCount: 0,
    });
    expect(v).toEqual({ ok: false, reason: "continue-without-work" });
  });

  it("accepts 'I cannot tell' after a look, and only then (2026-12-21 boxed replays T1, T7)", () => {
    const vm = "[Sun 2026-12-20 17:33 GMT+1] Is the TIA Portal VM on Desk1 running?";
    const vmAnswer =
      "**Jarvis:** *I cannot reach Desk1, sir, but I should say where the fault sits: this Pi has no network at all.*\n\nWhat I know: Desk1's Tailscale address answers on nothing.";
    const studio = "[Sun 2026-12-20 17:33 GMT+1] Is NNGui Studio live?";
    const studioAnswer =
      "**Jarvis:** *The address is down from here, sir: the network says it is out of reach.*\n\nNNGui Studio was live at 15:12. Right now it does not answer: the address is unreachable from the Pi.";
    expect(checkLocalAnswer({ prompt: vm, text: vmAnswer, toolCount: 12 })).toEqual({ ok: true });
    expect(checkLocalAnswer({ prompt: studio, text: studioAnswer, toolCount: 4 })).toEqual({
      ok: true,
    });
    expect(checkLocalAnswer({ prompt: vm, text: vmAnswer, toolCount: 0 }).reason).toBe(
      "yes-no-unanswered",
    );
  });
  it("flags a yes/no question that gets no yes or no", () => {
    const v = checkLocalAnswer({
      prompt:
        "[Sat 2026-12-19 13:19 GMT+1] Ok, did you finish understanding everything the Tia Portal does? List the understood capabilities",
      text: "**Jarvis:** *The worker is reading the files, sir.*\n\nThe map is coming together across several drivers and protocols, with progress on most fronts.",
      toolCount: 2,
    });
    expect(v.ok).toBe(false);
  });

  it("passes a direct yes with evidence", () => {
    const v = checkLocalAnswer({
      prompt:
        "[Sat 2026-12-19 12:56 GMT+1] Did you manage to outsource some of the work to opus with the minimal-context skill? Did you improve it?",
      text: "**Jarvis:** *Yes to both, sir. The bare work order passed on the next seat.*\n\n**Did it work?** Yes, once the shape was right. Opus refused four times, then the bare engineering order passed and returned the report.",
      toolCount: 3,
    });
    expect(v).toEqual({ ok: true });
  });

  it("flags a spoken metaphor carrying a thin body", () => {
    const v = checkLocalAnswer({
      prompt: "[Sat 2026-12-19 15:37 GMT+1] Why does NX2 need a restart?",
      text: "**Jarvis:** *A restart is like a broom for a stuck login service.*\n\nIt will help.",
      toolCount: 1,
    });
    expect(v.ok).toBe(false);
  });

  it("flags a loop", () => {
    const s = "The extraction runs the moment NX2 answers the restart.";
    const v = checkLocalAnswer({ prompt: "status?", text: `${s} ${s} ${s}`, toolCount: 1 });
    expect(v).toEqual({ ok: false, reason: "loop" });
  });

  it("keeps a keep-going turn that did work", () => {
    const v = checkLocalAnswer({
      prompt: "keep going",
      text: "**Jarvis:** *The order went to the worker, sir.*\n\nSent the extraction order; the card is going.",
      toolCount: 2,
    });
    expect(v).toEqual({ ok: true });
  });
});

describe("resolveLocalAnswerRetryInstruction", () => {
  const base = {
    model: ollama,
    prompt: "keep going",
    assistantTexts: ["Status: the ticket waits."],
    toolCount: 0,
    aborted: false,
    timedOut: false,
    stopReason: "stop",
    hadPotentialSideEffects: false,
    sentViaMessagingTool: false,
  };
  it("returns an act-now instruction for an idle continue", () => {
    expect(resolveLocalAnswerRetryInstruction(base)?.reason).toBe("continue-without-work");
  });
  it("never rewrites after side effects, nor for other models, nor NO_REPLY", () => {
    expect(
      resolveLocalAnswerRetryInstruction({
        ...base,
        prompt: "Did it work?",
        assistantTexts: ["Hm."],
        hadPotentialSideEffects: true,
      }),
    ).toBeNull();
    expect(
      resolveLocalAnswerRetryInstruction({ ...base, model: { api: "anthropic-messages" } }),
    ).toBeNull();
    expect(
      resolveLocalAnswerRetryInstruction({ ...base, assistantTexts: ["NO_REPLY"] }),
    ).toBeNull();
  });
});

describe("an answer that stayed in the hidden thinking (2026-12-21 08:37, Swift-Qwen4)", () => {
  const blank = {
    model: ollama,
    prompt: "Is the Qwen4 model loaded on the Spark?",
    assistantTexts: [] as string[],
    finalText: "",
    toolCount: 5,
    aborted: false,
    timedOut: false,
    stopReason: "stop",
    hadPotentialSideEffects: true,
    sentViaMessagingTool: false,
  };
  it("asks once for the visible text, even after exec calls, and forbids repeating them", () => {
    const retry = resolveLocalAnswerRetryInstruction(blank);
    expect(retry?.reason).toBe("hidden-answer");
    expect(retry?.instruction).toContain("do not repeat any action");
  });
  it("still asks when only narration was shown before the tools", () => {
    const assistantTexts = ["Checking the model server on the Spark now."];
    expect(resolveLocalAnswerRetryInstruction({ ...blank, assistantTexts })?.reason).toBe(
      "hidden-answer",
    );
  });
  it("does not ask again when the answer stood before a last tool call, after a send, or after an abort", () => {
    const answered = { ...blank, assistantTexts: ["**Jarvis:** *Yes, sir.*\n\nIt is loaded."] };
    expect(resolveLocalAnswerRetryInstruction(answered)).toBeNull();
    expect(resolveLocalAnswerRetryInstruction({ ...blank, sentViaMessagingTool: true })).toBeNull();
    expect(resolveLocalAnswerRetryInstruction({ ...blank, aborted: true })).toBeNull();
    expect(resolveLocalAnswerRetryInstruction({ ...blank, stopReason: "error" })).toBeNull();
  });
});

describe("leanSkillsPrompt", () => {
  it("keeps every skill name, grouped by folder", () => {
    const full = [
      "<available_skills>",
      "  <skill>\n    <name>minimal-context-delegation</name>\n    <location>~/.openclaw/workspace/skills/minimal-context-delegation/SKILL.md</location>\n  </skill>",
      "  <skill>\n    <name>orca</name>\n    <location>~/.openclaw/workspace/skills/orca/SKILL.md</location>\n  </skill>",
      "  <skill>\n    <name>gog</name>\n    <location>~/.openclaw/workspace/skills/google-sheets/SKILL.md</location>\n  </skill>",
      "</available_skills>",
    ].join("\n");
    const lean = leanSkillsPrompt(full) ?? "";
    expect(lean).toContain("~/.openclaw/workspace/skills: minimal-context-delegation, orca");
    expect(lean).toContain("gog=~/.openclaw/workspace/skills/google-sheets/SKILL.md");
    expect(lean.length).toBeLessThan(full.length);
  });
  it("returns undefined for an empty catalogue", () => {
    expect(leanSkillsPrompt(undefined)).toBeUndefined();
    expect(leanSkillsPrompt("<available_skills></available_skills>")).toBeUndefined();
  });
});

describe("Opus-like turns (2026-12-20, unfinished thoughts)", () => {
  it("does not stream a lean local model's raw reasoning, and leaves other models alone", () => {
    expect(leanReasoningMode(ollama, "stream")).toBe("off");
    expect(leanReasoningMode(ollama, "on")).toBe("on");
    expect(leanReasoningMode({ api: "openai-codex-responses" }, "stream")).toBe("stream");
    expect(leanReasoningMode({ api: "ollama", params: { answerScaffold: false } }, "stream")).toBe(
      "stream",
    );
    expect(leanReasoningMode(ollama, undefined)).toBe("off");
  });

  it("asks for one sentence before every tool call", () => {
    expect(LEAN_ANSWER_CONTRACT).toMatch(/Before every tool call, write one short plain sentence/);
    expect(LEAN_ANSWER_CONTRACT).toMatch(
      /A question is not an order\..*offer it in one last sentence and wait for his yes/,
    );
  });

  it("checks only the final message, not the narration written before tools", () => {
    const final =
      "No, the order is not paid. Business Central shows no payment to IE3 since the 7th.";
    const base = {
      model: ollama,
      prompt: "[Sun 2026-12-20 08:57 GMT+1] Do you see that the payment has been done?",
      assistantTexts: ["I will read the IE3 ledger in Business Central.", final],
      toolCount: 1,
      aborted: false,
      timedOut: false,
      stopReason: "stop",
      hadPotentialSideEffects: false,
      sentViaMessagingTool: false,
    };
    // Judged together, the narration opens the "answer" and the yes/no looks unanswered.
    expect(resolveLocalAnswerRetryInstruction(base)?.reason).toBe("yes-no-unanswered");
    const finalText = final;
    expect(resolveLocalAnswerRetryInstruction({ ...base, finalText })).toBeNull();
  });
});

describe("narrated actions in the final reply (2026-12-20 stuck-sweep replays)", () => {
  const prompt = "[Sun 2026-12-20 17:33 GMT+1] stuck sweep: 0 to check, 1 dropped";
  it("flags the first replay: seven actions narrated after two reads", () => {
    const text =
      "No report in the 12-20 folder. Asking Astra for the cause order, then checking the ticket itself.The report is missing. Asking Astra before I decide whether to restart it.Astra agrees: check the worker first. Checking now.The worker is alive but its job is gone.";
    expect(checkLocalAnswer({ prompt, text, toolCount: 2 })).toEqual({
      ok: false,
      reason: "narrated-actions",
    });
  });
  it("flags the second replay: no tool call at all", () => {
    const text =
      "The Fore1 step is overdue past 17:30. I'm asking Astra for the likely causes first. Fore1 is proven: the report exists on the Pi, 22.7 KB.";
    expect(checkLocalAnswer({ prompt, text, toolCount: 0 })).toEqual({
      ok: false,
      reason: "narrated-actions",
    });
  });
  it("lets real answers through, past tense and sentences that only mention checking included", () => {
    for (const text of [
      "At 20:42 you asked how much memory was free. I checked `free` and answered about 5.0 GB available.",
      "**254 GB free.** A 40 GB file fits, leaving ~214 GB.",
      "Port **8096** (`http://192.168.1.100:8096/`, RobotVendor RCS-2000 lab). Staging 8097 (stopped), customer site 8098.",
      "I cannot move either step on this surface: the ticket tool needs a shell call, and my only tool now is read.",
    ]) {
      expect(
        checkLocalAnswer({ prompt: "[Sun 2026-12-20 20:40 GMT+1] status?", text, toolCount: 0 }).ok,
      ).toBe(true);
    }
    expect(narratedActionCount("Rechecking is not needed; the reading was 5 GB.")).toBe(0);
  });
});

describe("a change claimed by a turn that only read (2026-12-20 third 17:33 replay)", () => {
  const base = {
    model: ollama,
    prompt: "[Sun 2026-12-20 17:33 GMT+1] stuck sweep: 0 to check, 1 dropped",
    assistantTexts: [] as string[],
    toolCount: 3,
    aborted: false,
    timedOut: false,
    stopReason: "stop",
    hadPotentialSideEffects: false,
    sentViaMessagingTool: false,
  };
  const replay =
    "**Jarvis:** *Fore1 keeps good time, sir.*\n\nThe Fore1 timing report is finished and proven, and the step is marked done. The two blockers were the login gap and the idle CPU governor; both were fixed.";
  it("asks for a rewrite when only reads ran", () => {
    expect(resolveLocalAnswerRetryInstruction({ ...base, finalText: replay })?.reason).toBe(
      "claimed-change-without-change",
    );
    expect(
      resolveLocalAnswerRetryInstruction({
        ...base,
        finalText: "No report exists yet. I have sent it back to relaunch the job.",
      })?.reason,
    ).toBe("claimed-change-without-change");
  });
  it("leaves the same words alone after a turn that changed something", () => {
    expect(
      resolveLocalAnswerRetryInstruction({
        ...base,
        finalText: replay,
        hadPotentialSideEffects: true,
      }),
    ).toBeNull();
  });
  it("lets negations and plain read answers through", () => {
    for (const text of [
      "Nothing was sent to anyone. The sign-in request is still open.",
      "Port **8096** (`http://192.168.1.100:8096/`, RobotVendor RCS-2000 lab).",
      "The report is not there: the read came back with no such file.",
      "**254 GB free.** A 40 GB file fits.",
    ]) {
      expect(claimsChange(text)).toBe(false);
    }
  });
});

describe("checkLocalAnswer: an answer that copies the history label (2026-12-21)", () => {
  // Swift-Qwen4 in the ORBIS mega-chat, 12-21 21:30, 22:07 and 22:30: the stored answer (provider spark-ollama)
  // opened with the label local-model-history-marks.ts adds to other models' turns at send time only.
  const echoed =
    "[Earlier reply written by gpt-6.3-astra. Its tools ran outside this conversation and are not shown here, " +
    "so what it says it checked, read or sent is not a check you made. Check with your own tools before you repeat it.]" +
    "**Jarvis:** *Sir, the worker is broadening TIA Portal beyond offline viewing and editing, using verified routes " +
    "and recording the remaining limits.* → 📟 Same TIA Portal worker · beside ✉️ IE3 reply.";

  it("fails with its own reason, so the one retry tells the model not to copy it", () => {
    expect(
      checkLocalAnswer({ prompt: "How is the TIA Portal work going?", text: echoed, toolCount: 0 }),
    ).toEqual({
      ok: false,
      reason: "copied-history-label",
    });
  });

  it("does not fire on an answer that only mentions an earlier reply", () => {
    const plain =
      "**Jarvis:** *The earlier reply was written by Astra, sir.* The TIA worker is still running; its report is not in yet.";
    expect(checkLocalAnswer({ prompt: "Who wrote that?", text: plain, toolCount: 1 }).ok).toBe(
      true,
    );
  });

  it("does not fire on an answer that quotes the label on purpose", () => {
    const quoted =
      '**Jarvis:** *That note is the system\'s, sir.* Old turns of other models get the prefix "[Earlier reply written by gpt-6.3-astra. ...]" when they are sent.';
    expect(checkLocalAnswer({ prompt: "What is that label?", text: quoted, toolCount: 1 }).ok).toBe(
      true,
    );
  });
});
