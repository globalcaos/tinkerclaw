import {
  buildErrorEnvelope,
  outcomeFromEnvelope,
  plainErrorText,
} from "openclaw/plugin-sdk/fork-error-envelope";
import {
  isAgentPrompt,
  ownerWords,
  withoutLeadingPromptBlocks,
} from "openclaw/plugin-sdk/fork-prompt-envelope";
import { describe, expect, it } from "vitest";
import {
  EARLIER_CONVERSATION_CLOSE,
  EARLIER_CONVERSATION_OPEN,
  renderOtherModelTurns,
} from "./fresh-start-recap.js";
import { buildUnpromptedWakeMessage } from "./unprompted-turn.js";

// REGRESSION 2026-11-30 (bug-log.md `model-switch-context-lost`). In agent:main:tinker:mx0ui8a6 the chat ran on
// deepinfra/moonshotai/Kimi-K3 between two Claude turns. The next Claude turn resumed its own session, which never saw
// the Kimi turns, and the bridge sent it the last prompt only. The rows below are the gateway transcript's shapes for
// that stretch (session 97dff209, rows 715-780), the owner's words replaced by neutral ones.

const OWN = "claude-code";
const SENDER =
  'Sender (untrusted metadata):\n```json\n{\n  "label": "Tinker UI (webchat-ui)",\n  "id": "webchat-ui"\n}\n```\n\n';
const CONTRACT =
  "\n\n<!-- TINKERCLAW chat-row contract -->\nBefore EVERY tool call, say what it serves.";
const DATED_BRACKET = /\[[^\]\n]*\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*\]/;
const ERR = '__ERR_ENV__:{"kind":"error","id":"err_x","fatal":true}';

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const reply = (provider: string, model: string, text: string) => ({
  role: "assistant",
  provider,
  model,
  content: text
    ? [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text },
      ]
    : [{ type: "toolCall", id: "t1", name: "exec", arguments: {} }],
});
const claude = (text: string) => reply(OWN, "claude-opus-5-5", text);
const kimi = (text: string) => reply("deepinfra", "moonshotai/Kimi-K3", text);
const gateway = (text: string) => reply("openclaw", "gateway-injected", text);
const toolResult = (text: string) => ({
  role: "toolResult",
  content: [{ type: "text", text }],
});

const BEFORE = "[Mon 2026-11-30 13:39 GMT+1] Try the first belt again";
const CLAUDE_SAW = "Trying a different way into the first belt.";
const RETRIED = "[Mon 2026-11-30 13:49 GMT+1] The cell is in auto now, try the bits";
const K1 = "Bounded as before: the communication blocks only.";
const MOVED = "[Mon 2026-11-30 13:52 GMT+1] The first belt moved";
const K2 = "It worked, and the readings match what you saw.";
const K3 = "**Jarvis:** *One byte did it.* Committed the probe as dd37fb9.";
const AFTER = "[Mon 2026-11-30 13:56 GMT+1] Now the second belt";
const NOW = "[Mon 2026-11-30 14:00 GMT+1] Now the second belt, and update the app";

const INCIDENT = [
  user(BEFORE),
  claude(CLAUDE_SAW),
  user(RETRIED),
  reply(OWN, "claude-fable-5-2", ERR),
  user(RETRIED),
  claude(ERR),
  user(RETRIED.replace("13:49", "13:50")),
  kimi(K1),
  toolResult("stw23=047e"),
  kimi(""),
  gateway("Model set to deepinfra/moonshotai/Kimi-K3."),
  user(`${SENDER}${MOVED}`),
  kimi(K2),
  toolResult("dd37fb9 cell test part 3"),
  kimi(K3),
  user(AFTER),
  gateway("Model reset to default (claude-code/claude-opus-5-5)."),
  claude(ERR),
  user(`${SENDER}${NOW}`),
];

describe("renderOtherModelTurns", () => {
  it("gives the turns another model ran since this bridge's last real reply, oldest first", () => {
    const block = renderOtherModelTurns(INCIDENT, OWN, { sessionKey: "agent:main:tinker:abc" });
    expect(block).not.toBeNull();
    const b = block as string;
    expect(b.startsWith(EARLIER_CONVERSATION_OPEN)).toBe(true);
    expect(b.endsWith(EARLIER_CONVERSATION_CLOSE)).toBe(true);
    const at = (s: string) => b.indexOf(s);
    expect(at("The cell is in auto now")).toBeGreaterThan(0);
    expect(at("The cell is in auto now")).toBeLessThan(at(K1));
    expect(at(K1)).toBeLessThan(at("The first belt moved"));
    expect(at("The first belt moved")).toBeLessThan(at(K2));
    expect(at(K2)).toBeLessThan(at("Committed the probe as dd37fb9"));
    expect(b).toContain("REPLY (deepinfra/moonshotai/Kimi-K3):");
    expect(b).toContain("another model (deepinfra/moonshotai/Kimi-K3)");
    expect(b).toContain("The 5 prompts and replies follow");
    expect(b).toContain("the owner did not type it");
  });

  it("repeats nothing the Claude session already holds, and leaves out the prompt being sent", () => {
    const b = renderOtherModelTurns(INCIDENT, OWN) as string;
    expect(b).not.toContain("Try the first belt again");
    expect(b).not.toContain(CLAUDE_SAW);
    expect(b).not.toContain("Now the second belt");
    // A prompt retried three times was asked once.
    expect(b.split("The cell is in auto now")).toHaveLength(2);
  });

  it("carries no error envelope, gateway notice, tool output, reasoning or prelude", () => {
    const b = renderOtherModelTurns(INCIDENT, OWN) as string;
    expect(b).not.toContain("__ERR_ENV__");
    expect(b).not.toContain("Model set to");
    expect(b).not.toContain("Model reset to");
    expect(b).not.toContain("stw23=047e");
    expect(b).not.toContain("private reasoning");
    expect(b).not.toContain("untrusted metadata");
    expect(DATED_BRACKET.test(b)).toBe(false);
  });

  it("leaves every reader of the owner's words with his words only", () => {
    const b = renderOtherModelTurns(INCIDENT, OWN) as string;
    const rest = `<turn_context>\n## Runtime\n</turn_context>\n\n${NOW}${CONTRACT}`;
    const prompt = `${b}\n\n${rest}`;
    expect(withoutLeadingPromptBlocks(prompt)).toBe(NOW + CONTRACT);
    expect(ownerWords(prompt)).toBe("Now the second belt, and update the app");
    expect(isAgentPrompt(prompt)).toBe(false);
  });

  it("gives nothing once this bridge has replied after the other model", () => {
    const answered = [...INCIDENT, claude("The second belt runs now."), user(NOW)];
    expect(renderOtherModelTurns(answered, OWN)).toBeNull();
  });

  it("gives nothing to a chat that only ever ran here, or whose other replies are tool calls only", () => {
    expect(renderOtherModelTurns([user(BEFORE), claude(CLAUDE_SAW), user(NOW)], OWN)).toBeNull();
    expect(renderOtherModelTurns([], OWN)).toBeNull();
    expect(
      renderOtherModelTurns(
        [user(BEFORE), claude(CLAUDE_SAW), user(RETRIED), kimi(""), user(NOW)],
        OWN,
      ),
    ).toBeNull();
    // A gateway notice is not a model.
    expect(
      renderOtherModelTurns(
        [user(BEFORE), claude(CLAUDE_SAW), gateway("Model set to x."), user(NOW)],
        OWN,
      ),
    ).toBeNull();
  });

  it("gives a chat that started on another model its whole start", () => {
    const b = renderOtherModelTurns([user(MOVED), kimi(K2), user(NOW)], OWN) as string;
    expect(b).toContain("The first belt moved");
    expect(b).toContain(K2);
    expect(b).toContain("The 2 prompts and replies follow");
    expect(b).not.toContain("Now the second belt");
  });

  it("keeps the newest turns inside the budget and names where the older ones are", () => {
    const many = [user(BEFORE), claude(CLAUDE_SAW)];
    for (let i = 0; i < 30; i++) {
      many.push(user(`[Mon 2026-11-30 13:${String(10 + i)} GMT+1] question ${i}`));
      many.push(kimi(`answer ${i} ${"x".repeat(200)}`));
    }
    many.push(user(NOW));
    const b = renderOtherModelTurns(many, OWN, {
      sessionKey: "agent:main:tinker:abc",
      maxMessages: 10,
    }) as string;
    expect(b).toContain("answer 29");
    expect(b).not.toContain("answer 24 ");
    expect(b).toContain("The 10 prompts and replies follow");
    expect(b).toContain("50 older ones are left out");
    expect(b).toContain('"sessionKey":"agent:main:tinker:abc"');
  });
});

// FORK 2026-12-22 (bug id repeated-instruction-lost)
describe("an instruction given twice", () => {
  it("is quoted twice when the first one was answered", () => {
    const b = renderOtherModelTurns(
      [
        user(BEFORE),
        claude(CLAUDE_SAW),
        user("[Mon 2026-11-30 13:49 GMT+1] Continue"),
        kimi("Phase one is done."),
        user("[Mon 2026-11-30 13:52 GMT+1] Continue"),
        kimi("Phase two is done."),
        user(NOW),
      ],
      OWN,
    ) as string;
    expect(b.slice(b.indexOf("PROMPT:"), b.indexOf(EARLIER_CONVERSATION_CLOSE)).trim()).toBe(
      [
        "PROMPT:\n(Mon 2026-11-30 13:49 GMT+1) Continue",
        "REPLY (deepinfra/moonshotai/Kimi-K3):\nPhase one is done.",
        "PROMPT:\n(Mon 2026-11-30 13:52 GMT+1) Continue",
        "REPLY (deepinfra/moonshotai/Kimi-K3):\nPhase two is done.",
      ].join("\n\n"),
    );
  });
});

// FORK 2026-12-22 (bug id error-card-on-a-channel): there a failed turn of this bridge says so in words, not with a card.
it("a failed turn of a chat on a channel is no proof that the session read the chat up to there", () => {
  const card = buildErrorEnvelope({ raw: "fetch failed: ECONNRESET" });
  const failed = { ...claude(plainErrorText(card)), outcome: outcomeFromEnvelope(card) };
  const b = renderOtherModelTurns(
    [user(BEFORE), claude(CLAUDE_SAW), user(MOVED), kimi(K2), user(AFTER), failed, user(NOW)],
    OWN,
  );
  expect(b ?? "no block").toContain(K2);
});

// FORK 2026-12-22 (bug id reply-without-a-prompt-as-anchor): a reply of this bridge says that its session has read the
// chat up to there, because the prompt it answers carried the missed turns. Two kinds of turn send no prompt.
describe("a turn of this bridge that sent its session no prompt", () => {
  const wake = buildUnpromptedWakeMessage({
    id: "bgt-a1-b2",
    notices: [{ taskId: "t1", status: "completed", description: "build" }],
    liveTasks: [],
  });
  const QUIET = [
    [
      "a command of the CLI",
      "/compact",
      "⚙️ Compacted the Claude CLI's context (180k → 20k tokens).",
    ],
    [
      "a command with instructions",
      "/compact keep the belts",
      "⚙️ Compacted the Claude CLI's context.",
    ],
    ["a background answer the worker had kept", wake, "The build is done."],
  ] as const;

  it.each(QUIET)("does not hide the other model's turns: %s", (_what, asked, answer) => {
    const row = user(`[Mon 2026-11-30 13:58 GMT+1] ${asked}`);
    const b = renderOtherModelTurns(
      [user(BEFORE), claude(CLAUDE_SAW), user(MOVED), kimi(K2), row, claude(answer), user(NOW)],
      OWN,
    );
    expect(b ?? "no block").toContain("The first belt moved");
    expect(b).toContain(K2);
    expect(b).not.toContain("Try the first belt again");
    expect(b).toContain("The 2 prompts and replies follow");
  });

  it("does not hide them either when a plugin's block stands in front of the wake", () => {
    const row = user(
      `<pace level="low">\nKeep it short.\n</pace>\n\n[Mon 2026-11-30 13:58 GMT+1] ${wake}`,
    );
    const b = renderOtherModelTurns(
      [user(BEFORE), claude(CLAUDE_SAW), user(MOVED), kimi(K2), row, claude("Done."), user(NOW)],
      OWN,
    );
    expect(b ?? "no block").toContain(K2);
  });

  it.each(QUIET)("is not one of the other model's turns: %s", (_what, asked, answer) => {
    const row = user(`[Mon 2026-11-30 13:54 GMT+1] ${asked}`);
    const b = renderOtherModelTurns(
      [user(MOVED), kimi(K2), row, claude(answer), user(RETRIED), kimi(K3), user(NOW)],
      OWN,
    );
    expect(b).toContain("The 4 prompts and replies follow");
    expect(b).not.toContain("13:54");
  });

  it.each(QUIET)("changes nothing once a real prompt was answered: %s", (_what, asked, answer) => {
    const row = user(`[Mon 2026-11-30 13:58 GMT+1] ${asked}`);
    const answered = [user(MOVED), kimi(K2), user(AFTER), claude("It runs."), row, claude(answer)];
    expect(renderOtherModelTurns([...answered, user(NOW)], OWN)).toBeNull();
  });
});
