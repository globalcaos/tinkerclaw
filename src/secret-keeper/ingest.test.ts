import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  filterInboundContext,
  filterInboundText,
  INGEST_SWITCH_ENV,
  KEEPER_CONFIG_ENV,
  KEEPER_RECIPIENTS_PATH,
  KEEPER_SPOOL_PATH,
  keeperPaths,
} from "./ingest.js";
import { checkTools } from "./test-tools.js";

// Planted fakes (FAKE marker). A provider key (D2) and a password in words (D3, which the filter leaves alone).
const FAKE_KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE";
const FAKE_GH = ["ghp", "FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"].join("_");
// The test sandbox moves HOME: src/test-tools.ts looks in AGE_BIN, /opt/keeper/bin, PATH and the real home, and a
// missing tool FAILS the suite unless KEEPER_ALLOW_SKIP=1 (turn 09: a proof must not skip without saying so).
const TOOLS = checkTools(["age", "age-keygen"]);
const AGE = TOOLS.found.age;
const AGE_KEYGEN = TOOLS.found["age-keygen"];
const HANDLE = /\[\[SECRET:[a-z2-7]{8}\]\]/gu;

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-ingest-"));
  dirs.push(d);
  return d;
}
function keypair(dir: string, name: string): { identity: string; recipient: string } {
  const identity = path.join(dir, `${name}.key`);
  const out = spawnSync(AGE_KEYGEN!, ["-o", identity], { encoding: "utf8" });
  const recipient = /age1[0-9a-z]{58}/u.exec(`${out.stderr}${out.stdout}`)?.[0];
  if (!recipient) {
    throw new Error("age-keygen gave no recipient");
  }
  return { identity, recipient };
}
function setup() {
  const dir = tmp();
  const a = keypair(dir, "keeper");
  const b = keypair(dir, "recovery");
  const recipientsPath = path.join(dir, "recipients.txt");
  fs.writeFileSync(recipientsPath, `# test recipients\n${a.recipient}\n${b.recipient}\n`);
  const spoolDir = path.join(dir, "spool");
  return { dir, a, b, options: { enabled: true, recipientsPath, spoolDir, ageBinary: AGE } };
}
function decrypt(file: string, identity: string): string {
  return spawnSync(AGE!, ["-d", "-i", identity, file], { encoding: "utf8" }).stdout;
}

let errorSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  errorSpy.mockRestore();
  logSpy.mockRestore();
  delete process.env[INGEST_SWITCH_ENV];
  delete process.env[KEEPER_CONFIG_ENV];
  for (const d of dirs.splice(0)) {
    for (const f of fs.readdirSync(d, { recursive: true, withFileTypes: true })) {
      if (f.isFile()) {
        fs.rmSync(path.join(f.parentPath, f.name), { force: true });
      }
    }
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("ingest filter: off", () => {
  it("does nothing by default: same string, nothing created, nothing logged", () => {
    const env = setup();
    const text = `use ${FAKE_KEY} please`;
    const { enabled: _enabled, ...withoutSwitch } = env.options;
    expect(filterInboundText(text, withoutSwitch)).toBe(text);
    expect(fs.existsSync(env.options.spoolDir)).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("does nothing with the switch off explicitly, and leaves a context object untouched", () => {
    const env = setup();
    const ctx = { Body: `k ${FAKE_KEY}`, RawBody: `k ${FAKE_KEY}` };
    const before = { ...ctx };
    expect(filterInboundContext(ctx, { ...env.options, enabled: false })).toBe(ctx);
    expect(ctx).toEqual(before);
    expect(fs.existsSync(env.options.spoolDir)).toBe(false);
  });

  it("is silent when the switch is on but the recipients file is missing", () => {
    const dir = tmp();
    const text = `use ${FAKE_KEY} please`;
    const options = {
      enabled: true,
      recipientsPath: path.join(dir, "absent.txt"),
      spoolDir: path.join(dir, "spool"),
    };
    expect(filterInboundText(text, options)).toBe(text);
    expect(fs.existsSync(options.spoolDir)).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it.skipIf(fs.existsSync(KEEPER_RECIPIENTS_PATH))(
    "is silent with the real switch on and the default recipients path absent",
    () => {
      process.env[INGEST_SWITCH_ENV] = "1";
      const text = `use ${FAKE_KEY} please`;
      expect(filterInboundText(text)).toBe(text);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
    },
  );
});

describe.skipIf(TOOLS.skip)("ingest filter: on", () => {
  beforeAll(() => {
    if (TOOLS.missing.length) throw new Error(TOOLS.message);
  });
  it("replaces a D2 key by a handle, spools it encrypted to both recipients, and records no value", () => {
    const env = setup();
    const out = filterInboundText(`please use ${FAKE_KEY} for the call`, env.options);
    const handles = out.match(HANDLE) ?? [];
    expect(handles).toHaveLength(1);
    expect(out).not.toContain("FAKEFAKE");
    expect(out.startsWith("please use [[SECRET:")).toBe(true);
    const id = /SECRET:([a-z2-7]{8})/u.exec(out)![1];
    const spoolFile = path.join(env.options.spoolDir, `${id}.age`);
    expect(fs.statSync(spoolFile).mode & 0o777).toBe(0o600);
    expect(decrypt(spoolFile, env.a.identity)).toBe(FAKE_KEY);
    expect(decrypt(spoolFile, env.b.identity)).toBe(FAKE_KEY);
    expect(fs.readFileSync(spoolFile).includes(Buffer.from("FAKEFAKE"))).toBe(false);
    const records = fs.readFileSync(path.join(env.options.spoolDir, "records.jsonl"), "utf8");
    expect(records).not.toContain("FAKEFAKE");
    const record = JSON.parse(records.trim()) as Record<string, unknown>;
    expect(record).toMatchObject({
      kind: "adoption",
      handle: id,
      detector: "d2-anthropic",
      exposed_to_jarvis: "no",
      store: "ingest",
    });
    expect(record.digest).toMatch(/^[0-9a-f]{12}$/u);
    expect(fs.statSync(path.join(env.options.spoolDir, "records.jsonl")).mode & 0o777).toBe(0o600);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("leaves text without a D2 finding untouched, and D3 phrases too", () => {
    const env = setup();
    const plain = "the weather is fine and the password is hunter2FAKE for now";
    expect(filterInboundText(plain, env.options)).toBe(plain);
    expect(fs.existsSync(env.options.spoolDir)).toBe(false);
  });

  it("gives two different keys two handles, and is idempotent on its own output", () => {
    const env = setup();
    const out = filterInboundText(`a ${FAKE_KEY} b ${FAKE_GH} c`, env.options);
    const handles = out.match(HANDLE) ?? [];
    expect(new Set(handles).size).toBe(2);
    expect(filterInboundText(out, env.options)).toBe(out);
    expect(fs.readdirSync(env.options.spoolDir).filter((f) => f.endsWith(".age"))).toHaveLength(2);
  });

  it("adopts one value once across the fields of a context, and covers every text field", () => {
    const env = setup();
    const text = `use ${FAKE_KEY} now`;
    const ctx: Record<string, unknown> = {
      Body: text,
      BodyForAgent: `[Fri] ${text}`,
      BodyForCommands: text,
      RawBody: text,
      CommandBody: text,
      Transcript: text,
      ThreadStarterBody: text,
      ThreadHistoryBody: text,
      ReplyToBody: text,
      UntrustedContext: [text, "no secret here"],
      InboundHistory: [
        { sender: "Ana", body: text, timestamp: 1 },
        { sender: "Bo", body: "hello" },
      ],
      SessionKey: "agent:main:x",
    };
    filterInboundContext(ctx, env.options);
    expect(JSON.stringify(ctx)).not.toContain("FAKEFAKE");
    const handles = new Set(JSON.stringify(ctx).match(HANDLE));
    expect(handles.size).toBe(1);
    expect(fs.readdirSync(env.options.spoolDir).filter((f) => f.endsWith(".age"))).toHaveLength(1);
    expect(ctx.SessionKey).toBe("agent:main:x");
    expect((ctx.UntrustedContext as string[])[1]).toBe("no secret here");
    const history = ctx.InboundHistory as Array<{
      sender: string;
      body: string;
      timestamp?: number;
    }>;
    expect(history[0]).toMatchObject({ sender: "Ana", timestamp: 1 });
    expect(history[0].body).toMatch(/^use \[\[SECRET:[a-z2-7]{8}\]\] now$/u);
    expect(history[1].body).toBe("hello");
  });

  it("leaves a marker, never the raw value, and logs no value, when adoption fails (one recipient only)", () => {
    const env = setup();
    const lone = path.join(env.dir, "lone.txt");
    fs.writeFileSync(lone, `${env.a.recipient}\n`);
    const out = filterInboundText(`use ${FAKE_KEY}`, { ...env.options, recipientsPath: lone });
    expect(out).toBe("use <redacted:d2-anthropic>");
    expect(errorSpy).toHaveBeenCalled();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("FAKEFAKE");
    expect(fs.existsSync(env.options.spoolDir)).toBe(false);
  });

  it("leaves a marker when the spool cannot be written", () => {
    const env = setup();
    const blocker = path.join(env.dir, "blocker");
    fs.writeFileSync(blocker, "a file where a folder should be");
    const out = filterInboundText(`use ${FAKE_KEY}`, {
      ...env.options,
      spoolDir: path.join(blocker, "spool"),
    });
    expect(out).toBe("use <redacted:d2-anthropic>");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("FAKEFAKE");
  });
});

describe("the one config shared with the scrubber (turn 05, task G)", () => {
  it("uses the defaults when no config file exists", () => {
    process.env[KEEPER_CONFIG_ENV] = path.join(tmp(), "missing.json");
    expect(keeperPaths()).toEqual({ recipients: KEEPER_RECIPIENTS_PATH, spool: KEEPER_SPOOL_PATH });
  });

  it("takes the recipients file and the spool from scrubber.json, and encrypts there", () => {
    const env = setup();
    const cfg = path.join(env.dir, "scrubber.json");
    const spool = path.join(env.dir, "shared-spool");
    fs.writeFileSync(
      cfg,
      JSON.stringify({
        recipients: env.options.recipientsPath,
        spool,
        classes: { transcripts: "report" },
      }),
    );
    process.env[KEEPER_CONFIG_ENV] = cfg;
    expect(keeperPaths()).toEqual({ recipients: env.options.recipientsPath, spool });
    const out = filterInboundText(`key ${FAKE_KEY}`, { enabled: true, ageBinary: AGE });
    expect(out).not.toContain(FAKE_KEY);
    const handle = /\[\[SECRET:([a-z2-7]{8})\]\]/u.exec(out)?.[1];
    expect(handle).toBeTruthy();
    expect(decrypt(path.join(spool, `${handle}.age`), env.a.identity)).toBe(FAKE_KEY);
  });

  it("reads no config while the filter is off", () => {
    const dir = tmp();
    const cfg = path.join(dir, "scrubber.json");
    fs.writeFileSync(cfg, "{not json");
    process.env[KEEPER_CONFIG_ENV] = cfg;
    expect(filterInboundText(`key ${FAKE_KEY}`)).toBe(`key ${FAKE_KEY}`);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
