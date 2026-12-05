import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { fortuneForKey, provisionalChatName } from "../shared/fortune-cookies.js";
import { listSessionsFromStore } from "./session-utils.js";

// `ui.newChatName`: the name a chat wears until it has one of its own. The page mints the same
// name for the same key (tinker-ui createTab), so both sides go through provisionalChatName.

describe("the provisional name of a chat", () => {
  const KEY = "agent:main:tinker:abc123";
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "new-chat-name-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function list(cfg: OpenClawConfig, entries: Record<string, Partial<SessionEntry>>) {
    const storePath = path.join(dir, "sessions.json");
    const store = Object.fromEntries(
      Object.entries(entries).map(([key, entry], i) => [
        key,
        { sessionId: `s${i}`, updatedAt: Date.now(), ...entry } as SessionEntry,
      ]),
    );
    fs.writeFileSync(storePath, JSON.stringify(store));
    const { sessions } = listSessionsFromStore({ cfg, storePath, store, opts: {} });
    const onDisk = (key: string) =>
      (JSON.parse(fs.readFileSync(storePath, "utf8")) as Record<string, SessionEntry>)[key]
        ?.cookiePhrase;
    return { name: (key: string) => sessions.find((s) => s.key === key)?.cookiePhrase, onDisk };
  }

  test("is the plain default when the install sets nothing, and its fortune when it sets an empty text", () => {
    expect(list({}, { [KEY]: {} }).name(KEY)).toBe("New chat");
    expect(list({ ui: { newChatName: "" } }, { [KEY]: {} }).name(KEY)).toBe(fortuneForKey(KEY));
    expect(list({ ui: { newChatName: "  " } }, { [KEY]: {} }).name(KEY)).toBe(fortuneForKey(KEY));
  });

  test("is the configured text, also for a chat that already wore its fortune, and it is stored", async () => {
    const listed = list(
      { ui: { newChatName: "Untitled" } },
      { [KEY]: { cookiePhrase: fortuneForKey(KEY) } },
    );
    expect(listed.name(KEY)).toBe("Untitled");
    await vi.waitFor(() => expect(listed.onDisk(KEY)).toBe("Untitled"));
  });

  test("never replaces a name the chat was given", () => {
    const entries = { [KEY]: { cookiePhrase: "Summer plans", cookiePhraseUserSet: true as const } };
    expect(list({ ui: { newChatName: "New chat" } }, entries).name(KEY)).toBe("Summer plans");
  });

  test("is the same for the page's short key and the server's long one", () => {
    for (const plain of [undefined, ""]) {
      expect(provisionalChatName("tinker:abc123", plain)).toBe(provisionalChatName(KEY, plain));
    }
  });
});
