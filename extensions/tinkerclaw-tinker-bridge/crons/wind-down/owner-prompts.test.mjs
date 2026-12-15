import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectOwnerPrompts, ownerWords } from "./owner-prompts.mjs";

const stamp = "[Sun 2026-12-13 12:44 GMT+1] ";

test("a timestamp does not turn a worker or system notice into the owner's words", () => {
  assert.equal(ownerWords(stamp + "I want a proper butler")?.text, "I want a proper butler");
  assert.match(
    ownerWords(stamp + '🔘 Sent by a tap on the button "Alpha" Alpha was tapped')?.text ?? "",
    /Alpha was tapped/,
  );
  for (const body of [
    "(AGENT) Learning editor reports",
    "Agent-to-agent announce step.",
    "Update profile `337157.md`.",
    "**Jarvis:** *The gate holds.*",
    "You've hit your 5-hour limit",
    "(System) The gateway restarted and replayed a prompt",
    "Mega-chat 23:36, approved: ONE further recovery",
    "Owner, 20:47, his words: fix the Gantt",
    "From the Thalamus role policy ticket (agent:main:tinker:mxisn5rh), not from the architect. The ledger is live.",
    "From the camera ticket (agent:main:tinker:mxcam001), not from the architect. Three streams passed.",
  ]) {
    assert.equal(ownerWords(stamp + body), null, body);
  }
  assert.equal(
    ownerWords(
      "<turn_context>\n## Subagent Context\n</turn_context>\n" + stamp + "Please work on this",
    ),
    null,
  );
  assert.equal(
    ownerWords(
      'Sender (untrusted metadata):\n```json\n{\n  "label": "cli"\n}\n```\n' +
        stamp +
        "Owner decision forwarded by an agent",
    ),
    null,
  );
});

test("inter-session provenance wins over a human-looking stamped body", async () => {
  const dir = mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "wind-down-owner-test-"));
  const user = (text, provenance) =>
    JSON.stringify({
      message: {
        role: "user",
        content: [{ type: "text", text: stamp + text }],
        ...(provenance && { provenance }),
      },
    });
  try {
    writeFileSync(
      path.join(dir, "sample.jsonl"),
      [
        user("I want a proper butler"),
        user("Owner decision: I want a proper butler", {
          kind: "inter_session",
          sourceTool: "sessions_send",
        }),
        JSON.stringify({
          promptSource: "sdk",
          message: {
            role: "user",
            content: [{ type: "text", text: stamp + "A worker with a timestamp" }],
          },
        }),
        JSON.stringify({
          promptSource: "sdk",
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  'Sender (untrusted metadata):\n```json\n{\n  "label": "Tinker UI (webchat-ui)"\n}\n```\n' +
                  stamp +
                  "A typed SDK prompt",
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );
    const prompts = await collectOwnerPrompts({
      dirs: [dir],
      sinceMs: Date.parse("2026-12-13T03:00:00+01:00"),
      untilMs: Date.parse("2026-12-14T03:00:00+01:00"),
      timeZone: "Europe/Madrid",
    });
    assert.deepEqual(
      prompts.map((prompt) => prompt.text),
      ["I want a proper butler", "A typed SDK prompt"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
