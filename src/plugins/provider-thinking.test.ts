import { afterEach, describe, expect, it } from "vitest";
import { resolveSupportedThinkingLevel } from "../auto-reply/thinking.js";
import type { ProviderThinkingLevelId } from "./provider-thinking.types.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import {
  pinActivePluginChannelRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "./runtime.js";

const UP_TO_HIGH: ProviderThinkingLevelId[] = ["off", "low", "medium", "high"];
const UP_TO_MAX: ProviderThinkingLevelId[] = [...UP_TO_HIGH, "xhigh", "max"];

function registryWithClaude(levels: ProviderThinkingLevelId[]) {
  const registry = createEmptyPluginRegistry();
  registry.providers.push({
    pluginId: "claude-code",
    source: "test",
    provider: {
      id: "claude-code",
      label: "Claude Code",
      auth: [],
      resolveThinkingProfile: () => ({ levels: levels.map((id) => ({ id })) }),
    },
  });
  return registry;
}

const claudeLevel = (level: "xhigh" | "max") =>
  resolveSupportedThinkingLevel({ provider: "claude-code", model: "claude-sonnet-4-6", level });

// The stored level (sessions-patch) and the level of each turn both come from this resolver.
describe("a provider's thinking levels after a scoped plugin load", () => {
  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  it("come from the registry pinned at gateway start when the active one lacks the provider", () => {
    const startup = registryWithClaude(UP_TO_MAX);
    setActivePluginRegistry(startup);
    pinActivePluginChannelRegistry(startup);
    expect(claudeLevel("max")).toBe("max");

    setActivePluginRegistry(createEmptyPluginRegistry());

    expect(claudeLevel("max")).toBe("max");
    expect(claudeLevel("xhigh")).toBe("xhigh");
  });

  it("come from the active registry when it has the provider", () => {
    const startup = registryWithClaude(UP_TO_MAX);
    setActivePluginRegistry(startup);
    pinActivePluginChannelRegistry(startup);

    setActivePluginRegistry(registryWithClaude(UP_TO_HIGH));

    expect(claudeLevel("max")).toBe("high");
  });
});
