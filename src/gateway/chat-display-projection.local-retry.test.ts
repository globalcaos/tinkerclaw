import { describe, expect, test } from "vitest";
import { RETRY_TEXT } from "../agents/embedded-agent-runner/local-model-retry-text.js";
import { isShownHistoryUserRow, projectChatDisplayMessages } from "./chat-display-projection.js";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const answer = (text: string) => ({
  role: "assistant",
  stopReason: "stop",
  content: [{ type: "text", text }],
});

describe("the answer check's retry instruction is not a row the user typed", () => {
  test("every instruction is hidden, and both answers around it stay", () => {
    for (const text of Object.values(RETRY_TEXT)) {
      const rows = projectChatDisplayMessages([
        user("is it live?"),
        answer("It is live."),
        user(text),
        answer("I could not check."),
      ]);
      expect(rows.map((r) => r.role)).toEqual(["user", "assistant", "assistant"]);
      expect(isShownHistoryUserRow(user(text))).toBe(false);
    }
  });

  test("a wording that was replaced on 2026-12-21 stays hidden in old chats", () => {
    const old =
      "He asked a yes-or-no question. Start your reply with yes, no, or partly, then give the evidence in at most four short sentences.";
    expect(isShownHistoryUserRow(user(old))).toBe(false);
  });

  test("a message that quotes the instruction, or carries a picture, stays", () => {
    const text = RETRY_TEXT["unchecked-status"];
    expect(isShownHistoryUserRow(user(`Why does the chat say this? ${text}`))).toBe(true);
    expect(
      isShownHistoryUserRow({
        role: "user",
        content: [
          { type: "text", text },
          { type: "image", data: "x" },
        ],
      }),
    ).toBe(true);
  });
});
