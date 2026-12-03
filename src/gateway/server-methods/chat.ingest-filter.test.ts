import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { WebSocket } from "ws";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import {
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
  testState,
  writeSessionStore,
} from "../test-helpers.js";
import { installConnectedControlUiServerSuite } from "../test-with-server.js";

// The Secret Keeper ingest filter is dormant (plan 4.6, unit 2.5). chat.send calls it with no options, so this test
// hands it options through a mock and drives the REAL chat.send over the socket. The filter's own cases live in
// src/secret-keeper/ingest.test.ts.
const ingest = vi.hoisted(() => ({ options: undefined as Record<string, unknown> | undefined }));
vi.mock("../../secret-keeper/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../secret-keeper/api.js")>();
  return {
    ...actual,
    filterInboundText: (text: string) => actual.filterInboundText(text, ingest.options),
  };
});

installGatewayTestHooks({ scope: "suite" });

let ws: WebSocket;
installConnectedControlUiServerSuite((started) => {
  ws = started.ws;
});

// FAKE provider key (D2).
const FAKE_KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE";
const age = process.env.AGE_BIN;
const haveAge =
  Boolean(age) && Boolean(age && readdirSafe(path.dirname(age)).includes("age-keygen"));

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function filesHolding(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      if (readFileSync(file).includes(Buffer.from(needle))) {
        hits.push(file);
      }
    }
  }
  return hits;
}

async function sendAndCapture(
  message: string,
  key: string,
): Promise<{ ctx: Record<string, unknown>; dir: string; transcriptEvents: string[] }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gw-ingest-"));
  testState.sessionStorePath = path.join(dir, "sessions.json");
  await writeSessionStore({ entries: { main: { sessionId: "sess-main", updatedAt: Date.now() } } });
  let ctx: Record<string, unknown> = {};
  const transcriptEvents: string[] = [];
  const stopListening = onSessionTranscriptUpdate((update) => {
    transcriptEvents.push(JSON.stringify(update));
  });
  dispatchInboundMessageMock.mockImplementationOnce(async (...args: unknown[]) => {
    ctx = (args[0] as { ctx: Record<string, unknown> }).ctx;
    return undefined;
  });
  const finalPromise = onceMessage(
    ws,
    (o) =>
      o.type === "event" &&
      o.event === "chat" &&
      o.payload?.state === "final" &&
      o.payload?.runId === key,
    8000,
  );
  const res = await rpcReq(ws, "chat.send", { sessionKey: "main", message, idempotencyKey: key });
  expect(res.ok).toBe(true);
  await finalPromise;
  await new Promise((resolve) => setTimeout(resolve, 300));
  stopListening();
  return { ctx, dir, transcriptEvents };
}

describe("chat.send and the dormant ingest filter", () => {
  beforeEach(() => {
    dispatchInboundMessageMock.mockReset();
    ingest.options = undefined;
  });

  test("filter off (the default): the key reaches the context unchanged", async () => {
    const { ctx, dir, transcriptEvents } = await sendAndCapture(
      `use ${FAKE_KEY} now`,
      "idem-ingest-off",
    );
    try {
      expect(String(ctx.Body)).toContain(FAKE_KEY);
      expect(String(ctx.RawBody)).toContain(FAKE_KEY);
      // control for the "on" case below: with the filter off the key IS published to the transcript listeners
      expect(transcriptEvents.some((e) => e.includes("FAKEFAKE"))).toBe(true);
    } finally {
      testState.sessionStorePath = undefined;
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test.skipIf(!haveAge)(
    "filter on: the context and every file under the store hold a handle, never the key",
    async () => {
      const keysDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gw-ingest-keys-"));
      const keygen = path.join(path.dirname(age as string), "age-keygen");
      const recipients = ["a", "b"].map((name) => {
        const out = spawnSync(keygen, ["-o", path.join(keysDir, `${name}.key`)], {
          encoding: "utf8",
        });
        return /age1[0-9a-z]{58}/u.exec(`${out.stderr}${out.stdout}`)?.[0] ?? "";
      });
      const recipientsPath = path.join(keysDir, "recipients.txt");
      await fs.writeFile(recipientsPath, `${recipients.join("\n")}\n`);
      ingest.options = {
        enabled: true,
        recipientsPath,
        spoolDir: path.join(keysDir, "spool"),
        ageBinary: age,
      };
      const { ctx, dir, transcriptEvents } = await sendAndCapture(
        `use ${FAKE_KEY} now`,
        "idem-ingest-on",
      );
      try {
        for (const field of ["Body", "RawBody", "CommandBody", "BodyForAgent"]) {
          expect(String(ctx[field])).toMatch(/\[\[SECRET:[a-z2-7]{8}\]\]/u);
          expect(String(ctx[field])).not.toContain("FAKEFAKE");
        }
        // the transcript listeners (what writes the transcript) and every file under the store: never the key
        expect(transcriptEvents.length).toBeGreaterThan(0);
        expect(transcriptEvents.join("")).not.toContain("FAKEFAKE");
        expect(transcriptEvents.join("")).toMatch(/\[\[SECRET:[a-z2-7]{8}\]\]/u);
        expect(filesHolding(dir, "FAKEFAKE")).toEqual([]);
        expect(
          readdirSync(path.join(keysDir, "spool")).filter((f) => f.endsWith(".age")),
        ).toHaveLength(1);
      } finally {
        testState.sessionStorePath = undefined;
        await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        for (const f of readdirSync(keysDir, { recursive: true, withFileTypes: true })) {
          if (f.isFile()) {
            await fs.rm(path.join(f.parentPath, f.name), { force: true });
          }
        }
        await fs.rm(keysDir, { recursive: true, force: true });
      }
    },
  );
});
