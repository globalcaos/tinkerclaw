/**
 * Secret keeper turn 21 (P3): the forensic session file is rewritten whole from memory on every dump
 * (persistSessionRun), so a redaction the scrubber made on disk came back at the next turn (the Amazon tab,
 * 2026-11-29 14:31). Cure at the writer: a dump is redacted once, when it enters memory, and a file the scrubber
 * rewrote is dropped from memory so the next read takes the disk copy. FAKE keys only.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE";
let stateDir = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "forensic-redact-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  vi.resetModules();
});

afterEach(() => {
  if (previousStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
  vi.resetModules();
});

function input(messages: unknown[], prompt = "hello") {
  return {
    runId: "run-1",
    sessionKey: "agent:main:tinker:t",
    model: "m",
    provider: "p",
    modelApi: "messages",
    systemPrompt: "## Tools\nkey " + KEY,
    messages,
    tools: [{ name: "x", description: "uses " + KEY }],
    effectivePrompt: prompt,
  };
}

function sessionFile(): string {
  const dir = path.join(stateDir, "forensic-sessions");
  return path.join(dir, fs.readdirSync(dir)[0]);
}

describe("forensic dump-writer redacts a dump as it enters memory", () => {
  it("no key reaches the session file or the memory copy, from any part of the dump", async () => {
    const mod = await import("./dump-writer.js");
    const msgs = [{ role: "user", content: "my key " + KEY }];
    await mod.captureForensicDump(input(msgs, "again " + KEY));
    await mod.finalizeForensicRun("agent:main:tinker:t", "run-1", [
      { role: "assistant", content: [{ type: "text", text: "you sent " + KEY }] },
    ]);
    expect(fs.readFileSync(sessionFile(), "utf8")).not.toContain(KEY);
    expect(JSON.stringify(mod.getDumpForSession("agent:main:tinker:t"))).not.toContain(KEY);
    expect(JSON.stringify(mod.getResponseForSession("agent:main:tinker:t"))).not.toContain(KEY);
    expect(msgs[0].content).toContain(KEY); // the live context is not touched
  });

  it("a message seen before is not redacted or stored again (one copy per message object)", async () => {
    const mod = await import("./dump-writer.js");
    const msgs: unknown[] = [{ role: "user", content: "a " + KEY }];
    await mod.captureForensicDump(input(msgs));
    msgs.push({ role: "assistant", content: "ok" });
    await mod.captureForensicDump(input(msgs));
    const lines = fs.readFileSync(sessionFile(), "utf8").split("\n");
    expect(lines.filter((l) => l.startsWith('{"p":{"role":"user"'))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('{"d":'))).toHaveLength(2);
    expect(
      mod.getDumpByIndexForSession("agent:main:tinker:t", 1).conversation_history.messages,
    ).toEqual([
      mod.getDumpByIndexForSession("agent:main:tinker:t", 0).conversation_history.messages[0],
      { role: "assistant", content: "ok" },
    ]);
  });

  it("a session file the scrubber rewrote is read back from disk, not written over from memory", async () => {
    const mod = await import("./dump-writer.js");
    await mod.captureForensicDump(input([{ role: "user", content: "first" }]));
    const file = sessionFile();
    const onDisk = fs.readFileSync(file, "utf8");
    expect(onDisk).toContain('"current_prompt":{"text":"hello"');
    fs.writeFileSync(
      file,
      onDisk.replace(
        '"current_prompt":{"text":"hello"',
        '"current_prompt":{"text":"[[SECRET:abcd1234]]"',
      ),
      "utf8",
    );
    expect(mod.forgetForensicSessionFile(file)).toBe(true);
    await mod.captureForensicDump(input([{ role: "user", content: "second" }]));
    expect(fs.readFileSync(file, "utf8")).toContain("[[SECRET:abcd1234]]");
    expect(mod.getDumpByIndexForSession("agent:main:tinker:t", 0).current_prompt.text).toBe(
      "[[SECRET:abcd1234]]",
    );
    expect(mod.getRunForSession("agent:main:tinker:t")?.calls).toHaveLength(2);
    expect(mod.forgetForensicSessionFile(path.join(stateDir, "elsewhere.json"))).toBe(false);
  });
});

describe("forgetForensicSessionFile drops every session that writes the file", () => {
  it("two keys that shape to one name (cut at 60, other characters to _) are both dropped", async () => {
    const mod = await import("./dump-writer.js");
    const base = "agent:main:fractal-reflection:" + "x".repeat(40);
    const a = base + ":one";
    const b = base + ":two";
    await mod.captureForensicDump({ ...input([{ role: "user", content: "a" }]), sessionKey: a });
    await mod.captureForensicDump({ ...input([{ role: "user", content: "b" }]), sessionKey: b });
    const file = sessionFile();
    expect(fs.readdirSync(path.dirname(file)).length).toBe(1);
    expect(mod.forgetForensicSessionFile(file)).toBe(true);
    expect(mod.forgetForensicSessionFile(file)).toBe(false);
  });
});
