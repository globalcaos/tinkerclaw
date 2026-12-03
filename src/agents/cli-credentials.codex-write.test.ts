import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readCodexCliCredentials, writeCodexCliCredentials } from "./cli-credentials.js";

const dirs: string[] = [];
function codexHome(content?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
  dirs.push(dir);
  if (content !== undefined) {
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(content));
  }
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("writeCodexCliCredentials", () => {
  it("puts the renewed key in Codex's own format and keeps the other fields", () => {
    const home = codexHome({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        access_token: "old-a",
        refresh_token: "old-r",
        id_token: "id-1",
        account_id: "acct",
      },
      last_refresh: "2026-11-21T16:04:57Z",
    });
    expect(
      writeCodexCliCredentials({ access: "new-a", refresh: "new-r" }, { codexHome: home }),
    ).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8"));
    expect(saved.auth_mode).toBe("chatgpt");
    expect(saved.tokens).toEqual({
      access_token: "new-a",
      refresh_token: "new-r",
      id_token: "id-1",
      account_id: "acct",
    });
    expect(saved.last_refresh).not.toBe("2026-11-21T16:04:57Z");
    expect(readCodexCliCredentials({ codexHome: home, platform: "linux" })).toEqual(
      expect.objectContaining({ access: "new-a", refresh: "new-r", accountId: "acct" }),
    );
  });

  it("refuses to create a Codex login file that does not exist", () => {
    const home = codexHome();
    expect(writeCodexCliCredentials({ access: "a", refresh: "r" }, { codexHome: home })).toBe(
      false,
    );
    expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
  });
});
