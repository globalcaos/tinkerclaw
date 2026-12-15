/**
 * FORK 2026-12-11: tinker.draft.* handlers and their scopes. set/get are WRITE (the tier of chat.send, which
 * the page's chat connection holds, never ADMIN); recent is READ. Errors never carry the draft's text.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  READ_SCOPE,
  WRITE_SCOPE,
  resolveLeastPrivilegeOperatorScopesForMethod,
  resolveRequiredOperatorScopeForMethod,
} from "../method-scopes.js";
import { listGatewayMethods } from "../server-methods-list.js";
import { coreGatewayHandlers } from "../server-methods.js";
import { createDraftStore, DRAFT_MAX_TEXT, setDraftStoreForTest } from "../tinker-draft-store.js";
import { tinkerDraftHandlers } from "./tinker-draft.js";

const SECRET_PROSE = "okapi-velvet-unsent-words-4410";
let dir = "";
let lines: string[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-draft-methods-"));
  lines = [];
  setDraftStoreForTest(
    createDraftStore({
      dir: () => dir,
      now: () => 42,
      log: { info: (m) => lines.push(m), warn: (m) => lines.push(m) },
      redact: (t) => t,
      fs: { writeFileSync: (f, d) => fs.writeFileSync(f, d), renameSync: fs.renameSync },
    }),
  );
});

afterEach(() => {
  setDraftStoreForTest(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function call(method: keyof typeof tinkerDraftHandlers, params: unknown) {
  const respond = vi.fn();
  void tinkerDraftHandlers[method]({
    req: {} as never,
    params: params as never,
    respond,
    context: {} as never,
    client: null,
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown, { message?: string } | undefined];
}

describe("tinker.draft.* methods", () => {
  it("are registered and scoped like chat.send (set/get) and READ (recent)", () => {
    for (const m of ["tinker.draft.set", "tinker.draft.get", "tinker.draft.recent"]) {
      expect(listGatewayMethods()).toContain(m);
      expect(coreGatewayHandlers[m]).toBeTypeOf("function");
    }
    expect(resolveRequiredOperatorScopeForMethod("tinker.draft.set")).toBe(WRITE_SCOPE);
    expect(resolveRequiredOperatorScopeForMethod("tinker.draft.get")).toBe(WRITE_SCOPE);
    expect(resolveRequiredOperatorScopeForMethod("chat.send")).toBe(WRITE_SCOPE);
    expect(resolveRequiredOperatorScopeForMethod("tinker.draft.recent")).toBe(READ_SCOPE);
    expect(resolveLeastPrivilegeOperatorScopesForMethod("tinker.draft.set")).toEqual([WRITE_SCOPE]);
  });

  it("set, get, delete on empty", () => {
    expect(
      call("tinker.draft.set", { sessionKey: "agent:main:k", text: "abc", clientAt: 7 }),
    ).toEqual([true, { updatedAt: 42 }]);
    const [, got] = call("tinker.draft.get", { sessionKey: "agent:main:k" });
    expect(got).toMatchObject({ text: "abc", updatedAt: 42 });
    expect((got as { now: number }).now).toBeTypeOf("number");
    call("tinker.draft.set", { sessionKey: "agent:main:k", text: "", clientAt: 8 });
    const cleared = call("tinker.draft.get", { sessionKey: "agent:main:k" })[1] as {
      text: string;
      updatedAt: number;
    };
    expect(cleared.text).toBe("");
    expect(cleared.updatedAt).toBeGreaterThan(0); // the tombstone keeps the time of the clearing
  });

  it("refuses bad params and a long text with an error that holds no text", () => {
    expect(call("tinker.draft.set", { sessionKey: "agent:main:k" })[0]).toBe(false);
    expect(call("tinker.draft.get", {})[0]).toBe(false);
    expect(call("tinker.draft.recent", {})[0]).toBe(false);
    const [ok, , err] = call("tinker.draft.set", {
      sessionKey: "agent:main:k",
      text: SECRET_PROSE.repeat(Math.ceil((DRAFT_MAX_TEXT + 1) / SECRET_PROSE.length)),
      clientAt: 1,
    });
    expect(ok).toBe(false);
    expect(JSON.stringify(err)).not.toContain("okapi");
    expect(lines.join("\n")).not.toContain("okapi");
  });

  it("recent answers no text", () => {
    call("tinker.draft.set", { sessionKey: "agent:main:k", text: SECRET_PROSE, clientAt: 1 });
    const [ok, payload] = call("tinker.draft.recent", { withinMs: 1000 });
    expect(ok).toBe(true);
    expect(payload).toEqual({
      sessions: [{ sessionKey: "agent:main:k", updatedAt: 42, length: SECRET_PROSE.length }],
    });
  });
});
