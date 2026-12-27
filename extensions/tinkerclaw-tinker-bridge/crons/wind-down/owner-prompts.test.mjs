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
    "You are the slave of the Quote Studio worker (master chat agent:main:tinker:mxqjuvoo). Work read-only.",
    "Order from your master chat (Jarvis). Screen captures for an internal presentation.",
    "[Family deck] ::ffff:100.64.0.30 pressed Send on the family deck page with four comments.",
    "[Quote Studio] ::ffff:192.168.0.156 pressed Send on the Quote Studio page at 13:27. One comment for Jarvis.",
    "Relaunched by Jarvis: at 22:04:09 a gateway restart's drain held the turn that was answering this chat.",
    "From the walls ticket (mxbo35ho). Round 3 is built in code.",
    "From mxey3sab 03:1x: Shambala live check PASSED",
    "TURN s17 of the Wenlow Footpath editor work",
    "# plants-100 · turn 05 order",
    "# Order s18: one rule for every reply",
    "ORBIS Projects (ticket mxz8xbm8), 23 Dec 08:1x: the TIA VM on Desk1 is OFF",
    "[Deck 2 · 💬] Jarvis (prova) ha premut «Envia a Jarvis»",
    "night-ready nav (slot 2). B head 9e9c8e5932e",
    "[from b3 loading, mxzj3vj6] Road drawing",
    "Roads (mxyj0c1i) to water: the final crossing list",
    "Nav to walls: build 16 received",
    "READY — mill channel first (ticket mxbo35yg).",
    "READY s17 (mxexr6s4), a separate item after s15",
    "editor (mxdgqyp8) on coins-offgrid-1223 a03a982.",
    "Add-on to my seq 35 (backup restore test)",
    "⟦Offload worker⟧ 08:0x: I am restarting your night waiter unit",
    "From ticket mxx0sr12: shared build is live.",
    "Installer (mxey3sab): ae4c594 cannot be booked yet.",
    "Nav (mxvilo6d) → installer: READY.",
    "Stuck sweep, 24 Dec ~13:15. Your step s26",
    "Pi nightly backup 2026-12-24-precheck-1800 warning: SHORT",
    "[s17 review] ## Verdict: CHANGES",
    "[lane] hjl-orders-1224 waiter D: build1 says report",
    "[meat-site-1224] Desk1 says 'report'",
    "Shared build files now include eeecf49a7f78.",
    "Verified LIVE on the served page at 13:39 CET",
    "From B2 (my0rzr2p), answers on READY 0ec405a",
    "People-far (citizens.js only): town2 on Desk1",
    "Loading (mxzj3vj6) → geo. Geo7 result",
    "Note from my09ko4s (Español): round 3 merged",
    "[Tinker page in Brazilian Portuguese: Answer in plain Brazilian Portuguese.",
    "READY (s23 lane C, mxey41hh): visitor-walkout-1225",
    "READY ab0ac4f2 (plants, try 6), from nav (mxvilo6d).",
    "Forest ticket mxwuirn8 here. READY (forest ticket mxwuirn8",
    "Nav handoff recorded (deferred, its minutes no longer fit).",
    "From plants (mxehcykx), 25 Dec 06:3x: flax waiter",
    "From forest (mxwuirn8): the oak wood is now rebased",
    "Ledger parts layout is LIVE (gateway pid 3732592",
    "[s20 env restart] restart rc=0, cache env 512.",
    "[Supervisor] Your s19-review subagent (1c224fbd) was ended",
    "🌡️ Desk1 guard: Desk1 saw: 15 °C rise in 20 s",
    '{"sessionKey": "agent:main:tinker:mxyrs3sm", "message": "From the business-area queue repair',
    "[b3 loading lane, geo9c result] Three more cold Desk1 phone pairs",
    "Ledger growth 3 h after the parts layout went live: 41 MB/h",
    "Pi backup rerun: state, then repos-wip (24 Dec)",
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

test("an owner prompt that starts like a worker notice stays his", () => {
  const typed =
    'Sender (untrusted metadata):\n```json\n{\n  "label": "Tinker UI (webchat-ui)"\n}\n```\n';
  for (const body of [
    "pi backup failed again, check it",
    "ledger growth is too big, why?",
    "forest ticket is stuck, what happened?",
    "nav handoff is unclear, who owns it now?",
  ]) {
    assert.equal(ownerWords(typed + stamp + body)?.text, body, body);
  }
});

test('an owner prompt that starts with "From the" stays his; only the handoff shape is dropped', () => {
  const typed =
    'Sender (untrusted metadata):\n```json\n{\n  "label": "Tinker UI (webchat-ui)"\n}\n```\n';
  for (const body of [
    "From the photos you sent yesterday, pick the three best for the family deck",
    "From the ticket list, which one is blocking the phone menu?",
  ]) {
    assert.equal(ownerWords(typed + stamp + body)?.text, body, body);
  }
  for (const body of [
    "From the roads lane (spurs), 23 Dec 04:20. Branch roads-spurs, head 78854d0: the full spur run finished.",
    "From The Garden (walls), 18:4x, on your 483c428: my answer to your zone list is code.",
    "From the installer mxey3sab: B6 a4386fc recorded.",
  ]) {
    assert.equal(ownerWords(stamp + body), null, body);
  }
  for (const body of [
    "From the walls ticket (mxbo35ho). Round 3 is built in code.",
    "From the camera ticket (agent:main:tinker:mxcam001), not from the architect. Three streams passed.",
    "From the ORBIS Projects ticket (mxz8xbm8): the TIA VM is off.",
  ]) {
    assert.equal(ownerWords(stamp + body), null, body);
  }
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
        JSON.stringify({
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  "## From the Shared Memory Bank\n\n## Retrieved Context\nNote\n\n" +
                  stamp +
                  "Use updated fixtures on disk with 3 presence nodes",
              },
            ],
          },
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  "## Retrieved Memory Context\n\n## Retrieved Context\nNote\n\n" +
                  stamp +
                  "Small UI correction to include in current build",
              },
            ],
          },
        }),
        user("Owner decision: I want a proper butler", {
          kind: "inter_session",
          sourceTool: "sessions_send",
        }),
        JSON.stringify({
          type: "api-request-blob",
          message: {
            role: "user",
            content: [{ type: "text", text: stamp + "A copied API request" }],
          },
        }),
        JSON.stringify({
          promptSource: "sdk",
          message: {
            role: "user",
            content: [{ type: "text", text: stamp + "A worker with a timestamp" }],
          },
        }),
        ...[
          '<earlier_conversation source="tinkerclaw-bridge">\nThe owner did not type it.\n',
          "<turn_context>\nAgent-to-agent reply step:\n</turn_context>\n",
        ].map((prefix) =>
          JSON.stringify({
            promptSource: "sdk",
            message: {
              role: "user",
              content: [
                {
                  type: "text",
                  text:
                    prefix +
                    'Sender (untrusted metadata):\n```json\n{ "label": "Tinker UI (webchat-ui)" }\n```\n' +
                    stamp +
                    "An earlier owner line\n" +
                    stamp +
                    "An agent's hand-over",
                },
              ],
            },
          }),
        ),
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
