import { beforeAll, describe, expect, it } from "vitest";
import {
  readAllowFromStoreMock,
  sendMessageMock,
  getAccessControlTestConfig,
  setAccessControlTestConfig,
  setupAccessControlTestHarness,
  upsertPairingRequestMock,
} from "./access-control.test-harness.js";

setupAccessControlTestHarness();
let checkInboundAccessControl: typeof import("./access-control.js").checkInboundAccessControl;
let resolveWhatsAppCommandAuthorized: typeof import("../inbound-policy.js").resolveWhatsAppCommandAuthorized;

beforeAll(async () => {
  ({ checkInboundAccessControl } = await import("./access-control.js"));
  ({ resolveWhatsAppCommandAuthorized } = await import("../inbound-policy.js"));
});

async function checkUnauthorizedWorkDmSender() {
  return checkInboundAccessControl({
    cfg: getAccessControlTestConfig() as never,
    accountId: "work",
    from: "+15550001111",
    selfE164: "+15550009999",
    senderE164: "+15550001111",
    group: false,
    pushName: "Stranger",
    isFromMe: false,
    sock: { sendMessage: sendMessageMock },
    remoteJid: "15550001111@s.whatsapp.net",
  });
}

function expectSilentlyBlocked(result: { allowed: boolean }) {
  expect(result.allowed).toBe(false);
  expect(upsertPairingRequestMock).not.toHaveBeenCalled();
  expect(sendMessageMock).not.toHaveBeenCalled();
}

async function checkCommandAuthorizedForDm(params: {
  cfg: Record<string, unknown>;
  accountId?: string;
  from?: string;
  senderE164?: string;
  selfE164?: string;
}) {
  return await resolveWhatsAppCommandAuthorized({
    cfg: params.cfg as never,
    msg: {
      accountId: params.accountId ?? "work",
      chatType: "direct",
      from: params.from ?? "+15550001111",
      senderE164: params.senderE164 ?? params.from ?? "+15550001111",
      selfE164: params.selfE164 ?? "+15550009999",
      body: "/status",
      to: params.selfE164 ?? "+15550009999",
    } as never,
  });
}

describe("checkInboundAccessControl pairing grace", () => {
  async function runPairingGraceCase(messageTimestampMs: number) {
    const connectedAtMs = 1_000_000;
    return await checkInboundAccessControl({
      cfg: getAccessControlTestConfig() as never,
      accountId: "default",
      from: "+15550001111",
      selfE164: "+15550009999",
      senderE164: "+15550001111",
      group: false,
      pushName: "Sam",
      isFromMe: false,
      messageTimestampMs,
      connectedAtMs,
      pairingGraceMs: 30_000,
      sock: { sendMessage: sendMessageMock },
      remoteJid: "15550001111@s.whatsapp.net",
    });
  }

  it("suppresses pairing replies for historical DMs on connect", async () => {
    const result = await runPairingGraceCase(1_000_000 - 31_000);

    expect(result.allowed).toBe(false);
    expect(upsertPairingRequestMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("sends pairing replies for live DMs", async () => {
    const result = await runPairingGraceCase(1_000_000 - 10_000);

    expect(result.allowed).toBe(false);
    expect(upsertPairingRequestMock).toHaveBeenCalled();
    expect(sendMessageMock).toHaveBeenCalled();
  });
});

describe("WhatsApp dmPolicy precedence", () => {
  it("uses account-level dmPolicy instead of channel-level (#8736)", async () => {
    // Channel-level says "pairing" but the account-level says "allowlist".
    // The account-level override should take precedence, so an unauthorized
    // sender should be blocked silently (no pairing reply).
    const cfg = {
      channels: {
        whatsapp: {
          dmPolicy: "pairing",
          accounts: {
            work: {
              dmPolicy: "allowlist",
              allowFrom: ["+15559999999"],
            },
          },
        },
      },
    };
    setAccessControlTestConfig(cfg);

    const result = await checkUnauthorizedWorkDmSender();
    const commandAuthorized = await checkCommandAuthorizedForDm({ cfg });
    expectSilentlyBlocked(result);
    expect(commandAuthorized).toBe(false);
  });

  it("inherits channel-level dmPolicy when account-level dmPolicy is unset", async () => {
    // Account has allowFrom set, but no dmPolicy override. Should inherit the channel default.
    // With dmPolicy=allowlist, unauthorized senders are silently blocked.
    const cfg = {
      channels: {
        whatsapp: {
          dmPolicy: "allowlist",
          accounts: {
            work: {
              allowFrom: ["+15559999999"],
            },
          },
        },
      },
    };
    setAccessControlTestConfig(cfg);

    const result = await checkUnauthorizedWorkDmSender();
    const commandAuthorized = await checkCommandAuthorizedForDm({ cfg });
    expectSilentlyBlocked(result);
    expect(commandAuthorized).toBe(false);
  });

  it("does not merge persisted pairing approvals in allowlist mode", async () => {
    const cfg = {
      channels: {
        whatsapp: {
          dmPolicy: "allowlist",
          accounts: {
            work: {
              allowFrom: ["+15559999999"],
            },
          },
        },
      },
    };
    setAccessControlTestConfig(cfg);
    readAllowFromStoreMock.mockResolvedValue(["+15550001111"]);

    const result = await checkUnauthorizedWorkDmSender();
    const commandAuthorized = await checkCommandAuthorizedForDm({ cfg });

    expectSilentlyBlocked(result);
    expect(commandAuthorized).toBe(false);
    expect(readAllowFromStoreMock).not.toHaveBeenCalled();
  });

  it("always allows same-phone DMs even when allowFrom is restrictive", async () => {
    const cfg = {
      channels: {
        whatsapp: {
          dmPolicy: "pairing",
          allowFrom: ["+15550001111"],
        },
      },
    };
    setAccessControlTestConfig(cfg);

    const result = await checkInboundAccessControl({
      cfg: getAccessControlTestConfig() as never,
      accountId: "default",
      from: "+15550009999",
      selfE164: "+15550009999",
      senderE164: "+15550009999",
      group: false,
      pushName: "Owner",
      isFromMe: false,
      sock: { sendMessage: sendMessageMock },
      remoteJid: "15550009999@s.whatsapp.net",
    });
    const commandAuthorized = await checkCommandAuthorizedForDm({
      cfg,
      accountId: "default",
      from: "+15550009999",
      senderE164: "+15550009999",
      selfE164: "+15550009999",
    });

    expect(result.allowed).toBe(true);
    expect(commandAuthorized).toBe(true);
    expect(upsertPairingRequestMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("does not broaden self-chat mode to every paired DM when allowFrom is empty", async () => {
    const cfg = {
      channels: {
        whatsapp: {
          dmPolicy: "pairing",
          allowFrom: [],
        },
      },
    };
    setAccessControlTestConfig(cfg);

    const result = await checkInboundAccessControl({
      cfg: getAccessControlTestConfig() as never,
      accountId: "default",
      from: "+15550001111",
      selfE164: "+15550009999",
      senderE164: "+15550001111",
      group: false,
      pushName: "Sam",
      isFromMe: false,
      sock: { sendMessage: sendMessageMock },
      remoteJid: "15550001111@s.whatsapp.net",
    });

    expect(result.allowed).toBe(false);
    expect(result.isSelfChat).toBe(false);
  });

  it("treats same-phone DMs as self-chat only when explicitly configured", async () => {
    const cfg = {
      channels: {
        whatsapp: {
          dmPolicy: "pairing",
          allowFrom: ["+15550009999"],
        },
      },
    };
    setAccessControlTestConfig(cfg);

    const result = await checkInboundAccessControl({
      cfg: getAccessControlTestConfig() as never,
      accountId: "default",
      from: "+15550009999",
      selfE164: "+15550009999",
      senderE164: "+15550009999",
      group: false,
      pushName: "Owner",
      isFromMe: false,
      sock: { sendMessage: sendMessageMock },
      remoteJid: "15550009999@s.whatsapp.net",
    });

    expect(result.allowed).toBe(true);
    expect(result.isSelfChat).toBe(true);
  });

  describe("DM delivered on a LID (2026-10-13)", () => {
    const LID_CHAT = "100000000000001@lid";
    const checkLidDm = async (allowFrom: string[], from = "+15550001111") => {
      setAccessControlTestConfig({
        channels: { whatsapp: { dmPolicy: "allowlist", allowFrom } },
      });
      return await checkInboundAccessControl({
        cfg: getAccessControlTestConfig() as never,
        accountId: "default",
        from,
        selfE164: "+15550009999",
        senderE164: from,
        group: false,
        pushName: "Peer",
        isFromMe: false,
        sock: { sendMessage: sendMessageMock },
        remoteJid: LID_CHAT,
      });
    };

    it("allows a sender listed by the E.164 their LID resolved to", async () => {
      const result = await checkLidDm(["+15550009999", "+15550001111"]);
      expect(result.allowed).toBe(true);
      expect(sendMessageMock).not.toHaveBeenCalled();
    });

    it("allows a sender listed only by their LID, device suffix ignored", async () => {
      expect((await checkLidDm(["+15550009999", "100000000000001@lid"])).allowed).toBe(true);
      expect((await checkLidDm(["+15550009999", "100000000000001:3@lid"])).allowed).toBe(true);
    });

    it("silently blocks a resolved LID sender who is not listed, with no pairing reply", async () => {
      const result = await checkLidDm(["+15550009999", "100000000000002@lid", "+15550002222"]);
      expectSilentlyBlocked(result);
    });

    it("accepts a sender listed only by their LID at the plugin's command gate", async () => {
      const authorize = async (allowFrom: string[]) =>
        await resolveWhatsAppCommandAuthorized({
          cfg: { channels: { whatsapp: { dmPolicy: "allowlist", allowFrom } } } as never,
          msg: {
            accountId: "default",
            chatType: "direct",
            from: "+15550001111",
            chatId: LID_CHAT,
            senderE164: "+15550001111",
            selfE164: "+15550009999",
            body: "/status",
            to: "+15550009999",
          } as never,
        });

      expect(await authorize(["100000000000001@lid"])).toBe(true);
      expect(await authorize(["100000000000002@lid"])).toBe(false);
    });

    it("never matches a LID entry against a phone-number chat", async () => {
      setAccessControlTestConfig({
        channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: ["15550001111@lid"] } },
      });
      const result = await checkInboundAccessControl({
        cfg: getAccessControlTestConfig() as never,
        accountId: "default",
        from: "+15550003333",
        selfE164: "+15550009999",
        senderE164: "+15550003333",
        group: false,
        isFromMe: false,
        sock: { sendMessage: sendMessageMock },
        remoteJid: "15550003333@s.whatsapp.net",
      });
      expectSilentlyBlocked(result);
    });
  });

  describe("group member listed by LID", () => {
    const MEMBER = "100000000000001:7@lid";
    const cfgFor = (groupAllowFrom: string[]) => ({
      channels: { whatsapp: { groupPolicy: "allowlist", groupAllowFrom } },
    });
    const checkMember = async (groupAllowFrom: string[]) =>
      await checkInboundAccessControl({
        cfg: cfgFor(groupAllowFrom) as never,
        accountId: "default",
        from: "120363400000000001@g.us",
        selfE164: "+15550009999",
        senderE164: null, // WhatsApp gave no phone number for this member
        group: true,
        isFromMe: false,
        sock: { sendMessage: sendMessageMock },
        remoteJid: "120363400000000001@g.us",
        participantJid: MEMBER,
      });
    const authorizeMember = async (groupAllowFrom: string[]) =>
      await resolveWhatsAppCommandAuthorized({
        cfg: cfgFor(groupAllowFrom) as never,
        msg: {
          accountId: "default",
          chatType: "group",
          from: "120363400000000001@g.us",
          chatId: "120363400000000001@g.us",
          senderJid: MEMBER,
          selfE164: "+15550009999",
          body: "/status",
          to: "+15550009999",
        } as never,
      });

    it("lets the listed member in, for messages and at the plugin's command gate", async () => {
      expect((await checkMember(["100000000000001@lid"])).allowed).toBe(true);
      expect(await authorizeMember(["100000000000001@lid"])).toBe(true);
    });

    it("still blocks a member whose LID is not listed", async () => {
      expect((await checkMember(["100000000000002@lid"])).allowed).toBe(false);
      expect(await authorizeMember(["100000000000002@lid"])).toBe(false);
    });
  });
});
