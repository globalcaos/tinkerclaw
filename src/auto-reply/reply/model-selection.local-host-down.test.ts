// 2026-12-20: a chat pinned to the Spark's Qwen4 while the Spark was off the network.
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { createModelSelectionState } from "./model-selection.js";

vi.mock("../../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: vi.fn(async () => []),
}));

const KEY = "agent:main:tinker:pinned";
let server: http.Server | undefined;
afterEach(() => {
  server?.close();
  vi.unstubAllEnvs();
});

function transcript(provider: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "lhd-")), "s.jsonl");
  writeFileSync(file, JSON.stringify({ message: { role: "assistant", provider, content: [] } }));
  return file;
}

async function run(params: { port: number; answeredBy: string; hasModelDirective?: boolean }) {
  const cfg = {
    agents: { defaults: { model: { primary: "claude-code/claude-opus-5-5", fallbacks: [] } } },
    models: {
      providers: {
        "spark-ollama": {
          api: "ollama",
          baseUrl: `http://127.0.0.1:${params.port}`,
          models: [{ id: "qwen4" }],
        },
      },
    },
  } as unknown as OpenClawConfig;
  const entry = {
    sessionId: "s",
    updatedAt: 1,
    providerOverride: "spark-ollama",
    modelOverride: "qwen4",
    modelOverrideSource: "user" as const,
    sessionFile: transcript(params.answeredBy),
  };
  const state = await createModelSelectionState({
    cfg,
    agentCfg: cfg.agents?.defaults,
    sessionEntry: entry,
    sessionStore: { [KEY]: entry },
    sessionKey: KEY,
    defaultProvider: "claude-code",
    defaultModel: "claude-opus-5-5",
    provider: "claude-code",
    model: "claude-opus-5-5",
    hasModelDirective: params.hasModelDirective ?? false,
    promptText: "stuck sweep: 0 to check",
  });
  return { state, entry };
}

describe("pinned local model, host down", () => {
  it("keeps the prompt for the pinned model in a chat a cloud model has answered in", async () => {
    const { state, entry } = await run({ port: 1, answeredBy: "claude-code" });
    expect(state).toMatchObject({ provider: "spark-ollama", thalamusNoCapacity: "local" });
    expect(state.localStandInNotice).toBeUndefined();
    expect(entry).toMatchObject({ providerOverride: "spark-ollama", modelOverride: "qwen4" });
  });

  it("with the stand-in switched on: runs this turn as Auto, says so, and keeps the pin", async () => {
    vi.stubEnv("OPENCLAW_LOCAL_MODEL_STAND_IN", "on");
    const { state, entry } = await run({ port: 1, answeredBy: "claude-code" });
    expect(state.provider).not.toBe("spark-ollama");
    expect(state.localStandInNotice).toContain("does not answer");
    expect(state.thalamusAutoChat).toBe(true);
    expect(entry).toMatchObject({ providerOverride: "spark-ollama", modelOverride: "qwen4" });
  });

  it("does not send a local-only chat to a cloud model", async () => {
    const { state } = await run({ port: 1, answeredBy: "spark-ollama" });
    expect(state).toMatchObject({ provider: "spark-ollama", thalamusNoCapacity: "local" });
    expect(state.localStandInNotice).toBeUndefined();
  });

  it("stays on the pinned model when the host answers", async () => {
    server = http.createServer((_req, res) => res.end("{}"));
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const { state } = await run({ port, answeredBy: "claude-code" });
    expect(state).toMatchObject({ provider: "spark-ollama", model: "qwen4" });
    expect(state.localStandInNotice).toBeUndefined();
  });
});
