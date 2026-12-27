import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isRevokedLoginNotice,
  isRevokedLoginResult,
  joinResults,
  waitForRenewedLogin,
} from "./login-renewal.js";
import type { CcStreamStdoutResult } from "./protocol.js";

// FORK 2026-12-21 (bug-log.md `login-renewal-kills-running-turns`). Keys here are made-up words.

let dir: string;
let file: string;
const write = (key: string, ageMs = 0) => {
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: key } }));
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
};
const OLD = 10 * 60_000;
const wait = (
  params: { triedKeys?: string[]; signal?: AbortSignal } = {},
  askVault: () => Promise<void> = async () => {},
  waitMs = 400,
) =>
  waitForRenewedLogin(
    { triedKeys: new Set(params.triedKeys), signal: params.signal },
    { credentialsPath: file, askVault, waitMs, pollMs: 10 },
  );

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "login-renewal-"));
  file = path.join(dir, "credentials.json");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("waitForRenewedLogin", () => {
  it("goes on when a new key replaces the refused one", async () => {
    write("FAKE-old", OLD);
    setTimeout(() => write("FAKE-new"), 60);
    expect(await wait()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("goes on at once when the new key landed just before the CLI gave up", async () => {
    write("FAKE-new", 2_000);
    const askVault = vi.fn(async () => {});
    expect(await wait({}, askVault)).not.toBeNull();
    expect(askVault).not.toHaveBeenCalled();
  });

  it("does not take a fetch that changed nothing for a renewal (no room: the client exits 0)", async () => {
    write("FAKE-same", OLD);
    const askVault = vi.fn(async () => {});
    expect(await wait({}, askVault)).toBeNull();
    expect(askVault).toHaveBeenCalled();
  });

  it("gives up when no new key comes, and never tries the same key twice", async () => {
    write("FAKE-old", OLD);
    expect(await wait()).toBeNull();
    write("FAKE-new");
    const first = (await wait()) as string;
    expect(await wait({ triedKeys: [first] })).toBeNull();
    setTimeout(() => write("FAKE-newer"), 60);
    const second = (await wait({ triedKeys: [first] })) as string;
    expect(second).not.toBe(first);
    write("FAKE-new"); // back to the first key
    expect(await wait({ triedKeys: [first, second] })).toBeNull();
  });

  it("ends at once on a Stop, and survives a missing file", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const at = Date.now();
    expect(await wait({ signal: stop.signal }, undefined, 5_000)).toBeNull();
    expect(Date.now() - at).toBeLessThan(2_000);
  });
});

describe("the refusal itself", () => {
  const result = (over: Partial<CcStreamStdoutResult>): CcStreamStdoutResult => ({
    type: "result",
    subtype: "success",
    session_id: "s",
    is_error: true,
    result: "Failed to authenticate: OAuth token revoked. Log in again.",
    ...over,
  });

  it("is read from the CLI's words, and no other login error counts", () => {
    expect(isRevokedLoginResult(result({}))).toBe(true);
    expect(isRevokedLoginResult(result({ result: "OAuth access token has been revoked." }))).toBe(
      true,
    );
    expect(isRevokedLoginResult(result({ is_error: false }))).toBe(false);
    expect(isRevokedLoginResult(result({ result: "Invalid authentication credentials" }))).toBe(
      false,
    );
    expect(isRevokedLoginResult(result({ result: undefined }))).toBe(false);
  });

  it("hides the top-level notice only", () => {
    const notice = { type: "assistant", api_error: "token_revoked", parent_tool_use_id: null };
    expect(isRevokedLoginNotice(notice)).toBe(true);
    expect(isRevokedLoginNotice({ ...notice, parent_tool_use_id: "toolu_1" })).toBe(false);
    expect(isRevokedLoginNotice({ type: "assistant", message: {} })).toBe(false);
  });

  it("adds up the cost of both parts and keeps the last answer", () => {
    const joined = joinResults(
      result({ num_turns: 119, duration_ms: 1000, usage: { output_tokens: 7, input_tokens: 1 } }),
      result({
        is_error: false,
        result: "done",
        num_turns: 3,
        duration_ms: 50,
        usage: { output_tokens: 5 },
      }),
    );
    expect(joined).toMatchObject({
      result: "done",
      is_error: false,
      num_turns: 122,
      duration_ms: 1050,
    });
    expect(joined.usage).toMatchObject({
      output_tokens: 12,
      input_tokens: 1,
      cache_read_input_tokens: 0,
    });
  });
});
