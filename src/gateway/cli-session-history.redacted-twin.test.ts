// FORK 2026-11-29 — a prompt served beside its own claude-cli IMPORT copy after the Secret Keeper's
// scrubber redacted both. A handle is drawn at random per place (extensions/tinkerclaw-secret-keeper
// scrubber/adopt.py), so the two stores hold `[[SECRET:…]]` with different ids for one pasted value.
// The texts differed, the dedup kept both, and each pasted prompt showed twice on the page after a
// reload (reported 2026-11-29 13:49). Fixture shapes are the live rows of agent:main:tinker:mx1n1whm
// (seq 9 and its import 5 s later, seq 11 and its import 0.2 s later), shortened. Every value and
// every handle here is invented.
import { describe, expect, it } from "vitest";
import { mergeImportedChatHistoryMessages as merge } from "./cli-session-history.merge.js";

const T = Date.parse("2026-11-29T11:18:17.519Z");
const ADDRESS = "https://www.amazon.es/ap/maplanding?";

function localRow(id: string, seq: number, ts: number, text: string) {
  return {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ts,
    __openclaw: { id, seq },
  };
}
function importRow(ext: string, ts: number, text: string) {
  return {
    role: "user",
    content: text,
    timestamp: ts,
    __openclaw: { importedFrom: "claude-cli", cliSessionId: "cli-1", externalId: ext },
  };
}
const ids = (rows: unknown[]) =>
  rows.map((r) => {
    const oc = (r as { __openclaw: { id?: string; externalId?: string } }).__openclaw;
    return oc.id ?? `cli:${oc.externalId}`;
  });

describe("a redacted prompt and its claude-cli import", () => {
  it("are one prompt when only the handles differ (the code alone was redacted)", () => {
    const pasted = (handle: string) =>
      `${ADDRESS}openid.mode=id_res&openid.sig=FAKEsig&serial=` +
      `&openid.oa2.authorization_code=[[SECRET:${handle}]]` +
      "&openid.ns.oa2=http%3A%2F%2Fwww.amazon.com%2Fap%2Fext%2Foauth%2F2";
    const merged = merge({
      localMessages: [localRow("c138445a", 9, T, pasted("aaaa2222"))],
      importedMessages: [importRow("b6137621", T + 4982, pasted("bbbb3333"))],
    });
    expect(ids(merged)).toEqual(["c138445a"]);
  });

  it("are one prompt when the whole query is one handle (a short text, 0.2 s apart)", () => {
    const merged = merge({
      localMessages: [localRow("38d02153", 11, T, `${ADDRESS}[[SECRET:cccc4444]]`)],
      importedMessages: [importRow("22f65ee4", T + 187, `${ADDRESS}[[SECRET:dddd5555]]`)],
    });
    expect(ids(merged)).toEqual(["38d02153"]);
  });

  it("stay two prompts when the words around the handle differ", () => {
    const merged = merge({
      localMessages: [
        localRow(
          "11111111",
          13,
          T,
          "Store [[SECRET:aaaa2222]] in the vault for the Amazon skill, please.",
        ),
      ],
      importedMessages: [
        importRow(
          "22222222",
          T + 500,
          "Delete [[SECRET:bbbb3333]] from the vault of the Amazon skill, please.",
        ),
      ],
    });
    expect(ids(merged)).toEqual(["11111111", "cli:22222222"]);
  });

  it("does not take a look-alike for a handle (wrong alphabet or length)", () => {
    // The scrubber's alphabet is a-z and 2-7, eight characters. The documentation example
    // `[[SECRET:ABCDEFGH]]` and a nine-character id are ordinary text and must compare as text.
    const merged = merge({
      localMessages: [
        localRow(
          "33333333",
          14,
          T,
          "The handle example in the rule file reads [[SECRET:ABCDEFGH]] in capitals.",
        ),
      ],
      importedMessages: [
        importRow(
          "44444444",
          T + 500,
          "The handle example in the rule file reads [[SECRET:ABCDEFGX]] in capitals.",
        ),
      ],
    });
    expect(ids(merged)).toEqual(["33333333", "cli:44444444"]);
  });
});

// FORK 2026-12-13 — a cron turn whose job text sets `TC_SESSION_KEY=…`: the stored row holds the log redactor's mask
// (6 + … + 4), the claude-cli copy the whole key, so each hourly turn drew twice (agent:main:tinker:mxaz7y75, 12:27:08
// and its import 12:27:13). Invented job text and keys.
describe("a cron prompt whose redacted ENV value differs from its claude-cli import", () => {
  const humor = '## Humor: the purple line only\n\n- "The kettle sings." → no reaction';
  const job = (key: string) =>
    `${humor}\n\n[cron:0f3c2a9e-1b2d-4c5e-8f70-a1b2c3d4e5f6 Garden hourly] Sweep using ` +
    `TC_SESSION_KEY=${key} node sweep.mjs. Report the delta.`;

  it("are one prompt when only the masked value differs", () => {
    const merged = merge({
      localMessages: [localRow("5cd26109", 21, T, job("agent:…ab12"))],
      importedMessages: [
        // The claude-cli copy after withoutChatRowContract (cli-session-history.ts), as the merge receives it.
        importRow("c0ffee01", T + 5600, job("agent:main:tinker:mxgardenab12")),
      ],
    });
    expect(ids(merged)).toEqual(["5cd26109"]);
  });

  it("stay two prompts when the words around the value differ", () => {
    const merged = merge({
      localMessages: [localRow("aaaaaaaa", 22, T, "Set API_KEY=one and run the garden job.")],
      importedMessages: [
        importRow("bbbbbbbb", T + 500, "Set API_KEY=two and stop the garden job."),
      ],
    });
    expect(ids(merged)).toEqual(["aaaaaaaa", "cli:bbbbbbbb"]);
  });
});
