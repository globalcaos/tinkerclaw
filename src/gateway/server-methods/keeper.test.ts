// FORK 2026-11-28 (Secret Keeper unit 2.6): keeper.status answers ingest on/off and the redaction cursor, no value.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keeperHandlers } from "./keeper.js";

describe("keeper.status", () => {
  let dir: string;
  const saved = { cfg: process.env.KEEPER_CONFIG, sw: process.env.TINKERCLAW_KEEPER_INGEST };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-status-"));
    fs.writeFileSync(
      path.join(dir, "scrubber.json"),
      JSON.stringify({ state_dir: dir, recipients: path.join(dir, "none.txt") }),
    );
    fs.writeFileSync(path.join(dir, "ledger.tsv"), "a\tb\tc\td\te\tf\tg\tredacted\n");
    process.env.KEEPER_CONFIG = path.join(dir, "scrubber.json");
    delete process.env.TINKERCLAW_KEEPER_INGEST;
  });
  afterEach(() => {
    if (saved.cfg === undefined) delete process.env.KEEPER_CONFIG;
    else process.env.KEEPER_CONFIG = saved.cfg;
    if (saved.sw !== undefined) process.env.TINKERCLAW_KEEPER_INGEST = saved.sw;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function call(params: unknown) {
    let out: { ok: boolean; payload: unknown } | null = null;
    await (keeperHandlers["keeper.status"] as (a: unknown) => Promise<void>)({
      params,
      respond: (ok: boolean, payload: unknown) => {
        out = { ok, payload };
      },
    });
    return out as unknown as {
      ok: boolean;
      payload: { ingest: boolean; cursor: number; redacted: number };
    };
  }

  it("answers ingest off and the ledger end, and does not fail on an unknown session", async () => {
    const r = await call({ sessionKey: "agent:main:tinker:does-not-exist", cursor: 0 });
    expect(r.ok).toBe(true);
    expect(r.payload.ingest).toBe(false);
    expect(r.payload.redacted).toBe(0);
    expect(r.payload.cursor).toBe(fs.statSync(path.join(dir, "ledger.tsv")).size);
    expect(JSON.stringify(r.payload)).not.toMatch(/SECRET|sk-/);
  });

  it("says ingest is off while the recipients file is missing, even with the switch on", async () => {
    process.env.TINKERCLAW_KEEPER_INGEST = "1";
    expect((await call({})).payload.ingest).toBe(false);
  });
});
