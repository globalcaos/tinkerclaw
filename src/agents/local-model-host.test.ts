import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatTransportErrorCopy } from "./embedded-agent-helpers/sanitize-user-facing-text.js";
import {
  isLocalModelHostDownError,
  localModelBaseUrl,
  resolveLocalModelHostState,
} from "./local-model-host.js";

const cfgFor = (baseUrl: string, api = "ollama") =>
  ({
    models: {
      providers: {
        spark: { baseUrl: "http://127.0.0.1:1", api, models: [{ id: "qwen", baseUrl }] },
      },
    },
  }) as unknown as OpenClawConfig;

let server: http.Server | undefined;
afterEach(() => {
  server?.close();
  vi.unstubAllEnvs();
});

async function transcript(providers: string[]): Promise<string> {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "lmh-")), "s.jsonl");
  const rows = providers.map((provider) =>
    JSON.stringify({ type: "message", message: { role: "assistant", provider, content: [] } }),
  );
  await fs.writeFile(file, rows.join("\n"));
  return file;
}

describe("local model host", () => {
  it("is up when the host answers, and is never asked for a cloud or public model", async () => {
    server = http.createServer((_req, res) => res.end("{}"));
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const up = cfgFor(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const base = { provider: "spark", model: "qwen" };
    expect(await resolveLocalModelHostState({ cfg: up, ...base })).toBe("up");
    expect(localModelBaseUrl(cfgFor("http://127.0.0.1:1", "openai"), "spark", "qwen")).toBe(
      undefined,
    );
    expect(localModelBaseUrl(cfgFor("https://ollama.com"), "spark", "qwen")).toBe(undefined);
  });

  it("keeps the prompt for the pinned model, also where a cloud model has answered (2026-12-21)", async () => {
    const down = { cfg: cfgFor("http://127.0.0.1:1"), provider: "spark", model: "qwen" };
    const mixed = await transcript(["claude-code", "spark", "openclaw"]);
    expect(await resolveLocalModelHostState({ ...down, sessionFile: mixed })).toBe("keep-local");
  });

  it("with the stand-in switched on, stands in only where a cloud model has already answered", async () => {
    vi.stubEnv("OPENCLAW_LOCAL_MODEL_STAND_IN", "on");
    const down = { cfg: cfgFor("http://127.0.0.1:1"), provider: "spark", model: "qwen" };
    const mixed = await transcript(["claude-code", "spark", "openclaw"]);
    const localOnly = await transcript(["spark", "openclaw"]);
    expect(await resolveLocalModelHostState({ ...down, sessionFile: mixed })).toBe("stand-in");
    expect(await resolveLocalModelHostState({ ...down, sessionFile: localOnly })).toBe(
      "keep-local",
    );
    expect(await resolveLocalModelHostState(down)).toBe("keep-local");
  });

  it("the stream's failure and the user's copy of it are both recognised", () => {
    const copy = formatTransportErrorCopy(
      "Local model host is unreachable (127.0.0.1:18140, ECONNREFUSED)",
    );
    expect(copy).toBe(
      "LLM request failed: the computer that runs this local model did not answer.",
    );
    expect(isLocalModelHostDownError(copy)).toBe(true);
    expect(isLocalModelHostDownError("LLM request failed: connection refused")).toBe(false);
  });
});
