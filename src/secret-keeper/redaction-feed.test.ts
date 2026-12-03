// Unit 2.6 (turn 07): the redaction feed the Tinker page polls. Scratch ledger, no value anywhere.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { redactionStatus } from "./redaction-feed.js";

const SID = "0003320f-f664-4e3d-9d9a-cd9b8919ad7b";
const OTHER = "11111111-2222-3333-4444-555555555555";

function line(sid: string, verb: string): string {
  return (
    [
      "2026-11-28T16:00:00Z",
      "sessions",
      `~/.openclaw/agents/main/sessions/${sid}.jsonl@803`,
      "[[SECRET:aaaabbbb]]",
      "d2-anthropic",
      "L1",
      "message.user",
      verb,
    ].join("\t") + "\n"
  );
}

describe("redactionStatus", () => {
  let dir: string;
  let ledger: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-feed-"));
    ledger = path.join(dir, "ledger.tsv");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("answers 0 with no ledger, and the end of the ledger on a first call (old history never counts)", () => {
    expect(redactionStatus({ sessionId: SID, cursor: 5, ledgerPath: ledger })).toEqual({
      cursor: 0,
      redacted: 0,
    });
    fs.writeFileSync(ledger, line(SID, "redacted"));
    expect(redactionStatus({ sessionId: SID, ledgerPath: ledger })).toEqual({
      cursor: fs.statSync(ledger).size,
      redacted: 0,
    });
  });

  it("counts only redactions of this session after the cursor, not reports and not other sessions", () => {
    fs.writeFileSync(ledger, line(SID, "redacted"));
    const first = redactionStatus({ sessionId: SID, ledgerPath: ledger });
    fs.appendFileSync(
      ledger,
      line(OTHER, "redacted") +
        line(SID, "would_redact") +
        line(SID, "redacted") +
        line(SID, "redacted"),
    );
    const next = redactionStatus({ sessionId: SID, cursor: first.cursor, ledgerPath: ledger });
    expect(next.redacted).toBe(2);
    expect(next.cursor).toBe(fs.statSync(ledger).size);
    expect(
      redactionStatus({ sessionId: SID, cursor: next.cursor, ledgerPath: ledger }).redacted,
    ).toBe(0);
  });

  it("leaves a half-written last line for the next call", () => {
    fs.writeFileSync(ledger, "");
    fs.appendFileSync(ledger, line(SID, "redacted") + line(SID, "redacted").slice(0, 30));
    const r = redactionStatus({ sessionId: SID, cursor: 0, ledgerPath: ledger });
    expect(r.redacted).toBe(1);
    expect(r.cursor).toBe(Buffer.byteLength(line(SID, "redacted")));
  });

  it("reads from the start when the ledger is shorter than the cursor (rotated)", () => {
    fs.writeFileSync(ledger, line(SID, "redacted"));
    expect(
      redactionStatus({ sessionId: SID, cursor: 10_000_000, ledgerPath: ledger }).redacted,
    ).toBe(1);
  });
});
