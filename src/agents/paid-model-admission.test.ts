import { describe, expect, it } from "vitest";
import { buildModelAliasLines } from "./model-alias-lines.js";
import { approvedSessionPaidModel, assertPaidModelAdmission } from "./paid-model-admission.js";

describe("paid model admission", () => {
  it("does not treat an old user-labeled pin as spending approval", () => {
    const entry = {
      modelOverrideSource: "user",
      providerOverride: "deepinfra",
      modelOverride: "vendor/model",
    };
    expect(approvedSessionPaidModel(entry)).toBeUndefined();
    expect(() =>
      assertPaidModelAdmission(
        { provider: entry.providerOverride, model: entry.modelOverride },
        approvedSessionPaidModel(entry),
      ),
    ).toThrow(/pay-per-token/);
  });
  it("requires exact approval for a key even under a subscription alias", () => {
    const seat = { provider: "openai-codex", model: "gpt-6.2-sol" };
    expect(() => assertPaidModelAdmission({ ...seat, auth: "oauth" })).not.toThrow();
    const paid = { ...seat, auth: "api-key" as const };
    expect(() => assertPaidModelAdmission(paid, "openai/gpt-6.2-sol")).toThrow(/pay-per-token/);
    expect(() => assertPaidModelAdmission(paid, "openai-codex/gpt-6.2-sol")).not.toThrow();
  });
  it("tells a chat how to approve, not only the CLI flag", () => {
    // 2026-12-14: a chat pinned to a DeepInfra model was refused twice with only "(--paid)", a flag
    // a chat cannot send; the approval a chat can give is a tap on the model in its picker.
    expect(() =>
      assertPaidModelAdmission({ provider: "deepinfra", model: "Qwen/Qwen3.8-2.4T-A95B" }),
    ).toThrow(
      /^refused: deepinfra\/Qwen\/Qwen3\.8-2\.4T-A95B is pay-per-token;.*model picker.*--paid/,
    );
  });
  it("never advertises metered aliases in worker model guidance", () => {
    expect(
      buildModelAliasLines({
        agents: {
          defaults: {
            models: {
              "deepinfra/vendor/Qwen": { alias: "qwen" },
              "deepinfra/vendor/Kimi": { alias: "kimi" },
              "openrouter/vendor/model": { alias: "other" },
              "ollama/qwen3": { alias: "qwen-local" },
            },
          },
        },
      }),
    ).toEqual(["- qwen-local: ollama/qwen3"]);
  });
});
