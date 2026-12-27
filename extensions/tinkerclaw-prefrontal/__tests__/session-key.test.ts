import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { describe, expect, it } from "vitest";
import { resolveSessionStoreKey } from "../../../src/gateway/session-store-key.js";
import { fullSessionKey } from "../session-key.js";

describe("the full key of a chat", () => {
  const configs: Record<string, OpenClawConfig> = {
    "no settings": {},
    "another default agent": { agents: { list: [{ id: "ops" }, { id: "main" }] } },
    "another name for the main chat": { session: { mainKey: "desk" } },
    "one chat for all": { session: { scope: "global" } },
  };
  const short = ["tinker:mxyy2nmz", "Tinker:MXYY2NMZ", "main", "desk", "global"];
  it.each(
    Object.entries(configs).flatMap(([name, cfg]) => short.map((key) => ({ name, cfg, key }))),
  )("is the one the gateway gives the turn: $key, $name", ({ cfg, key }) => {
    expect(fullSessionKey(key, cfg)).toBe(resolveSessionStoreKey({ cfg, sessionKey: key }));
  });

  it("stays as it is", () => {
    for (const key of ["agent:main:main", "agent:main:tinker:mxyy2nmz", "agent:ops:subagent:1"]) {
      for (const cfg of Object.values(configs)) {
        expect(fullSessionKey(key, cfg)).toBe(key);
      }
    }
  });
});
