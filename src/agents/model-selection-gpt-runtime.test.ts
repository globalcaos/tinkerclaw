// FORK 2026-12-08 (offload v2, lane G): codex/<id> passes the model allowlist wherever openai-codex/<id> does,
// without a second config entry and without a second picker row.
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import {
  buildAllowedModelSetWithFallbacks,
  buildConfiguredAllowlistKeys,
} from "./model-selection-shared.js";

const cfg = {
  agents: {
    defaults: {
      models: {
        "openai-codex/gpt-6.2-sol": {},
        "claude-code/claude-opus-5-5": {},
      },
    },
  },
} as unknown as OpenClawConfig;

describe("allowlist twins for the codex runtime", () => {
  it("buildConfiguredAllowlistKeys admits codex/<id> for each allowed openai-codex/<id>", () => {
    const keys = buildConfiguredAllowlistKeys({ cfg, defaultProvider: "claude-code" });
    expect(keys?.has("openai-codex/gpt-6.2-sol")).toBe(true);
    expect(keys?.has("codex/gpt-6.2-sol")).toBe(true);
    expect(keys?.has("codex/gpt-6.1-terra")).toBe(false);
    expect(keys?.has("codex/claude-opus-5-5")).toBe(false);
  });

  it("buildAllowedModelSetWithFallbacks adds the key, not a picker row", () => {
    const catalog = [
      { provider: "openai-codex", id: "gpt-6.2-sol", name: "Sol" },
      { provider: "codex", id: "gpt-6.2-sol", name: "Sol (codex)" },
      { provider: "claude-code", id: "claude-opus-5-5", name: "Opus" },
    ] as ModelCatalogEntry[];
    const allowed = buildAllowedModelSetWithFallbacks({
      cfg,
      catalog,
      defaultProvider: "claude-code",
      defaultModel: "claude-opus-5-5",
      fallbackModels: [],
    });
    expect(allowed.allowAny).toBe(false);
    expect(allowed.allowedKeys.has("codex/gpt-6.2-sol")).toBe(true);
    expect(allowed.allowedCatalog.some((entry) => entry.provider === "codex")).toBe(false);
  });
});
