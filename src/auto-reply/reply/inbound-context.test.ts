import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectChannelInboundContextContract as expectInboundContextContract } from "../../channels/plugins/contracts/test-helpers.js";
import type { MsgContext } from "../templating.js";

// The Secret Keeper ingest filter is dormant. This test hands it options through a mock, because finalizeInboundContext
// calls it with none; the filter's own cases live in src/secret-keeper/ingest.test.ts.
const ingest = vi.hoisted(() => ({ options: undefined as Record<string, unknown> | undefined }));
vi.mock("../../secret-keeper/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../secret-keeper/api.js")>();
  return {
    ...actual,
    filterInboundContext: (ctx: Record<string, unknown>) =>
      actual.filterInboundContext(ctx, ingest.options),
  };
});
import { finalizeInboundContext } from "./inbound-context.js";
import { normalizeInboundTextNewlines } from "./inbound-text.js";

describe("normalizeInboundTextNewlines", () => {
  it("normalizes real newlines and preserves literal backslash-n sequences", () => {
    const cases = [
      { input: "hello\r\nworld", expected: "hello\nworld" },
      { input: "hello\rworld", expected: "hello\nworld" },
      { input: "C:\\Work\\nxxx\\README.md", expected: "C:\\Work\\nxxx\\README.md" },
      {
        input: "Please read the file at C:\\Work\\nxxx\\README.md",
        expected: "Please read the file at C:\\Work\\nxxx\\README.md",
      },
      { input: "C:\\new\\notes\\nested", expected: "C:\\new\\notes\\nested" },
      { input: "Line 1\r\nC:\\Work\\nxxx", expected: "Line 1\nC:\\Work\\nxxx" },
    ] as const;

    for (const testCase of cases) {
      expect(normalizeInboundTextNewlines(testCase.input)).toBe(testCase.expected);
    }
  });
});

describe("inbound context contract (providers + extensions)", () => {
  const cases: Array<{ name: string; ctx: MsgContext }> = [
    {
      name: "whatsapp group",
      ctx: {
        Provider: "whatsapp",
        Surface: "whatsapp",
        ChatType: "group",
        From: "123@g.us",
        To: "+15550001111",
        Body: "[WhatsApp 123@g.us] hi",
        RawBody: "hi",
        CommandBody: "hi",
        SenderName: "Alice",
      },
    },
    {
      name: "telegram group",
      ctx: {
        Provider: "telegram",
        Surface: "telegram",
        ChatType: "group",
        From: "group:123",
        To: "telegram:123",
        Body: "[Telegram group:123] hi",
        RawBody: "hi",
        CommandBody: "hi",
        GroupSubject: "Telegram Group",
        SenderName: "Alice",
      },
    },
    {
      name: "slack channel",
      ctx: {
        Provider: "slack",
        Surface: "slack",
        ChatType: "channel",
        From: "slack:channel:C123",
        To: "channel:C123",
        Body: "[Slack #general] hi",
        RawBody: "hi",
        CommandBody: "hi",
        GroupSubject: "#general",
        SenderName: "Alice",
      },
    },
    {
      name: "discord channel",
      ctx: {
        Provider: "discord",
        Surface: "discord",
        ChatType: "channel",
        From: "group:123",
        To: "channel:123",
        Body: "[Discord #general] hi",
        RawBody: "hi",
        CommandBody: "hi",
        GroupSubject: "#general",
        SenderName: "Alice",
      },
    },
    {
      name: "signal dm",
      ctx: {
        Provider: "signal",
        Surface: "signal",
        ChatType: "direct",
        From: "signal:+15550001111",
        To: "signal:+15550002222",
        Body: "[Signal] hi",
        RawBody: "hi",
        CommandBody: "hi",
      },
    },
    {
      name: "imessage group",
      ctx: {
        Provider: "imessage",
        Surface: "imessage",
        ChatType: "group",
        From: "group:chat_id:123",
        To: "chat_id:123",
        Body: "[iMessage Group] hi",
        RawBody: "hi",
        CommandBody: "hi",
        GroupSubject: "iMessage Group",
        SenderName: "Alice",
      },
    },
    {
      name: "matrix channel",
      ctx: {
        Provider: "matrix",
        Surface: "matrix",
        ChatType: "channel",
        From: "matrix:channel:!room:example.org",
        To: "room:!room:example.org",
        Body: "[Matrix] hi",
        RawBody: "hi",
        CommandBody: "hi",
        GroupSubject: "#general",
        SenderName: "Alice",
      },
    },
    {
      name: "msteams channel",
      ctx: {
        Provider: "msteams",
        Surface: "msteams",
        ChatType: "channel",
        From: "msteams:channel:19:abc@thread.tacv2",
        To: "msteams:channel:19:abc@thread.tacv2",
        Body: "[Teams] hi",
        RawBody: "hi",
        CommandBody: "hi",
        GroupSubject: "Teams Channel",
        SenderName: "Alice",
      },
    },
    {
      name: "zalo dm",
      ctx: {
        Provider: "zalo",
        Surface: "zalo",
        ChatType: "direct",
        From: "zalo:123",
        To: "zalo:123",
        Body: "[Zalo] hi",
        RawBody: "hi",
        CommandBody: "hi",
      },
    },
    {
      name: "zalouser group",
      ctx: {
        Provider: "zalouser",
        Surface: "zalouser",
        ChatType: "group",
        From: "group:123",
        To: "zalouser:123",
        Body: "[Zalo Personal] hi",
        RawBody: "hi",
        CommandBody: "hi",
        GroupSubject: "Zalouser Group",
        SenderName: "Alice",
      },
    },
  ];

  for (const entry of cases) {
    it(entry.name, () => {
      const ctx = finalizeInboundContext({ ...entry.ctx });
      expectInboundContextContract(ctx);
    });
  }
});

describe("finalizeInboundContext and the dormant ingest filter", () => {
  // FAKE provider key (D2).
  const FAKE_KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE";
  const dirs: string[] = [];
  afterEach(() => {
    ingest.options = undefined;
    for (const dir of dirs.splice(0)) {
      for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (f.isFile()) {
          fs.rmSync(path.join(f.parentPath, f.name), { force: true });
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const baseCtx = (): MsgContext => ({
    Body: `use ${FAKE_KEY} now`,
    RawBody: `use ${FAKE_KEY} now`,
    CommandBody: `use ${FAKE_KEY} now`,
    SessionKey: "agent:main:test",
    From: "demo:user-1",
    To: "demo:bot",
    Provider: "demo",
  });

  it("changes nothing while the filter is off (the default)", () => {
    const ctx = finalizeInboundContext(baseCtx());
    expect(ctx.Body).toContain(FAKE_KEY);
    expect(ctx.BodyForAgent).toContain(FAKE_KEY);
    expect(ctx.BodyForCommands).toContain(FAKE_KEY);
  });

  const age = process.env.AGE_BIN;
  it.skipIf(!age || !fs.existsSync(age))(
    "hands every text field a handle, never the key, once the filter is on",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-ctx-"));
      dirs.push(dir);
      const keygen = path.join(path.dirname(age as string), "age-keygen");
      const recipients = ["a", "b"].map((name) => {
        const out = spawnSync(keygen, ["-o", path.join(dir, `${name}.key`)], { encoding: "utf8" });
        return /age1[0-9a-z]{58}/u.exec(`${out.stderr}${out.stdout}`)?.[0] ?? "";
      });
      const recipientsPath = path.join(dir, "recipients.txt");
      fs.writeFileSync(recipientsPath, `${recipients.join("\n")}\n`);
      ingest.options = {
        enabled: true,
        recipientsPath,
        spoolDir: path.join(dir, "spool"),
        ageBinary: age,
      };
      const ctx = finalizeInboundContext(baseCtx());
      for (const field of [
        "Body",
        "RawBody",
        "CommandBody",
        "BodyForAgent",
        "BodyForCommands",
      ] as const) {
        expect(ctx[field]).toMatch(/^use \[\[SECRET:[a-z2-7]{8}\]\] now$/u);
      }
      expect(JSON.stringify(ctx)).not.toContain("FAKEFAKE");
      expect(
        fs.readdirSync(path.join(dir, "spool")).filter((f) => f.endsWith(".age")),
      ).toHaveLength(1);
    },
  );
});
