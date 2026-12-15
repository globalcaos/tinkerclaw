import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import register from "./index.js";
import { findTicketCli, type RearmRunner, rearmTicketWakes, TICKET_CLI } from "./wake-rearm.js";

function logSink() {
  const info: string[] = [];
  const warn: string[] = [];
  return {
    info,
    warn,
    log: { info: (l: string) => info.push(l), warn: (l: string) => warn.push(l) },
  };
}

describe("the wake rearm at gateway start", () => {
  it("the plugin registers a gateway_start hook that runs `openclaw-ticket.mjs rearm`", () => {
    const hooks: string[] = [];
    register({ on: (name: string) => hooks.push(name), logger: logSink().log } as any);
    expect(hooks).toContain("gateway_start");
  });

  it("runs the ticket tool's rearm in a child process and logs each line it prints", async () => {
    const calls: Array<[string, string[]]> = [];
    const run: RearmRunner = (file, args, done) => {
      calls.push([file, args]);
      done(
        null,
        "ticket-wake-a: re-armed (agent:main:tinker:a)\nticket-wake-b: still live (agent:main:tinker:b)\n",
        "",
      );
    };
    const sink = logSink();
    await rearmTicketWakes(sink.log, run);
    expect(calls).toEqual([[process.execPath, [TICKET_CLI, "rearm"]]]);
    expect(fs.existsSync(TICKET_CLI)).toBe(true);
    expect(sink.info).toEqual([
      "[megachat] wake rearm: ticket-wake-a: re-armed (agent:main:tinker:a)",
      "[megachat] wake rearm: ticket-wake-b: still live (agent:main:tinker:b)",
    ]);
    expect(sink.warn).toEqual([]);
  });

  it("finds the tool from a chunk at the top of a build (dist/), where ./cli/ does not exist", () => {
    const dist = fs.mkdtempSync(path.join(os.tmpdir(), "megachat-dist-"));
    const cliDir = path.join(dist, "extensions", "tinkerclaw-megachat", "cli");
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, "openclaw-ticket.mjs"), "");
    const saved = process.env.OPENCLAW_TICKET_BIN;
    process.env.OPENCLAW_TICKET_BIN = path.join(dist, "absent.mjs");
    try {
      const found = findTicketCli(dist);
      expect(fs.existsSync(found)).toBe(true);
      expect(findTicketCli(path.join(dist, "extensions", "tinkerclaw-megachat"))).not.toBe("");
    } finally {
      if (saved === undefined) {
        delete process.env.OPENCLAW_TICKET_BIN;
      } else {
        process.env.OPENCLAW_TICKET_BIN = saved;
      }
      fs.rmSync(dist, { recursive: true, force: true });
    }
  });

  it("no tool found is a warning and no child process", async () => {
    const sink = logSink();
    let ran = false;
    await rearmTicketWakes(sink.log, () => (ran = true), "");
    expect(ran).toBe(false);
    expect(sink.warn).toEqual(["[megachat] wake rearm failed: openclaw-ticket.mjs not found"]);
  });

  it("a failed run is a warning, never a throw", async () => {
    const sink = logSink();
    await rearmTicketWakes(sink.log, (_f, _a, done) => done(new Error("exit 1"), "", "boom\n"));
    expect(sink.warn).toEqual(["[megachat] wake rearm failed: boom"]);
  });

  it("the real tool answers `rearm` with no caller and no records", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "megachat-rearm-"));
    const run: RearmRunner = (file, args, done) => {
      execFile(
        file,
        args,
        {
          encoding: "utf8",
          env: { ...process.env, OPENCLAW_STATE_DIR: state, TC_SESSION_KEY: "" },
        },
        (error, stdout, stderr) => done(error, stdout, stderr),
      );
    };
    const sink = logSink();
    await rearmTicketWakes(sink.log, run);
    expect(sink.warn).toEqual([]);
    expect(sink.info).toEqual(["[megachat] wake rearm: no wake records"]);
    fs.rmSync(state, { recursive: true, force: true });
  });
});
