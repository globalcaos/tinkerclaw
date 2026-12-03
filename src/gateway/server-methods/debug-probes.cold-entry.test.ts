import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { debugProbesHandlers } from "./debug-probes.js";

// FORK 2026-11-29 — the split session store keeps closed chats in sessions.cold.json; the
// debug probes must still find them.

let home = "";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "debug-probes-cold-"));
  vi.stubEnv("HOME", home);
  const sessionsDir = path.join(home, ".openclaw", "agents", "main", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, "sessions.json"), "{}");
  fs.writeFileSync(
    path.join(sessionsDir, "sessions.cold.json"),
    JSON.stringify({
      "agent:main:tinker:closed": {
        sessionId: "closed",
        sessionFile: path.join(sessionsDir, "closed.jsonl"),
        updatedAt: 1,
        deletedAt: 2,
      },
    }),
  );
  fs.writeFileSync(
    path.join(sessionsDir, "closed.jsonl"),
    `${JSON.stringify({ type: "message", message: { role: "user", content: "hi" } })}\n`,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function call(method: string, params: Record<string, unknown>): Promise<unknown> {
  let payload: unknown;
  const handler = debugProbesHandlers[method];
  await handler?.({
    params,
    respond: (_ok: boolean, result: unknown) => {
      payload = result;
    },
    context: { getRuntimeConfig: () => ({}) },
  } as unknown as Parameters<NonNullable<typeof handler>>[0]);
  return payload;
}

describe("debug probes on a split session store", () => {
  it("debug.session.state finds a closed chat", async () => {
    const result = (await call("debug.session.state", {
      sessionKey: "agent:main:tinker:closed",
    })) as { entry: { sessionId?: string } | null };
    expect(result.entry?.sessionId).toBe("closed");
  });

  it("debug.tail.lastN resolves a closed chat's transcript by key", async () => {
    const result = (await call("debug.tail.lastN", {
      sessionKey: "agent:main:tinker:closed",
    })) as { error?: string };
    expect(result.error).not.toBe("sessionFile or sessionKey required");
  });
});
