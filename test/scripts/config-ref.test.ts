// Secret Keeper turn 06: scripts/lib/config-ref.mjs resolves "${NAME}" from openclaw.json like the gateway does.
// FAKE values only; HOME points at a scratch folder so the real ~/.openclaw/.env is never read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs helper without types
import { resolveConfigRef } from "../../scripts/lib/config-ref.mjs";

const BEGIN = "// --- resolveConfigRef: begin (keep identical in every copy) ---";
const END = "// --- resolveConfigRef: end ---";

function block(text: string): string | null {
  const a = text.indexOf(BEGIN);
  const b = text.indexOf(END);
  return a >= 0 && b > a ? text.slice(a, b + END.length) : null;
}

describe("resolveConfigRef", () => {
  let home: string;
  const saved = { HOME: process.env.HOME, A: process.env.KEEPER_TEST_REF_A };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "keeper-ref-"));
    fs.mkdirSync(path.join(home, ".openclaw"));
    fs.writeFileSync(
      path.join(home, ".openclaw", ".env"),
      "# comment\nKEEPER_TEST_REF_B=FAKE-from-dotenv-b\nexport KEEPER_TEST_REF_C='FAKE-quoted-c'\nKEEPER_TEST_REF_A=FAKE-dotenv-loses\n",
    );
    process.env.HOME = home;
    delete process.env.KEEPER_TEST_REF_A;
  });

  afterEach(() => {
    process.env.HOME = saved.HOME;
    if (saved.A === undefined) delete process.env.KEEPER_TEST_REF_A;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("passes a plain value and a non-string through unchanged", () => {
    expect(resolveConfigRef("FAKE-plain-token")).toBe("FAKE-plain-token");
    expect(resolveConfigRef(undefined)).toBeUndefined();
    expect(resolveConfigRef(42)).toBe(42);
    expect(resolveConfigRef("prefix ${KEEPER_TEST_REF_B}")).toBe("prefix ${KEEPER_TEST_REF_B}");
  });

  it("takes the process environment first, then ~/.openclaw/.env (quotes removed)", () => {
    process.env.KEEPER_TEST_REF_A = "FAKE-from-env-a";
    expect(resolveConfigRef("${KEEPER_TEST_REF_A}")).toBe("FAKE-from-env-a");
    expect(resolveConfigRef("${KEEPER_TEST_REF_B}")).toBe("FAKE-from-dotenv-b");
    expect(resolveConfigRef("${KEEPER_TEST_REF_C}")).toBe("FAKE-quoted-c");
  });

  it("gives undefined, never the ${NAME} text, for a reference nobody defines", () => {
    expect(resolveConfigRef("${KEEPER_TEST_REF_MISSING}")).toBeUndefined();
    fs.rmSync(path.join(home, ".openclaw", ".env"));
    expect(resolveConfigRef("${KEEPER_TEST_REF_B}")).toBeUndefined();
  });

  it("every inline copy in scripts/ and skills/ is identical to the canonical block", () => {
    const root = path.resolve(__dirname, "../..");
    const canonical = block(fs.readFileSync(path.join(root, "scripts/lib/config-ref.mjs"), "utf8"));
    expect(canonical).not.toBeNull();
    const copies: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.(mjs|js|cjs)$/.test(e.name) &&
          p !== path.join(root, "scripts/lib/config-ref.mjs")
        ) {
          const t = fs.readFileSync(p, "utf8");
          if (t.includes("function resolveConfigRef")) {
            copies.push(path.relative(root, p));
            expect(block(t), path.relative(root, p)).toBe(canonical);
          }
        }
      }
    };
    walk(path.join(root, "scripts"));
    walk(path.join(root, "skills"));
    walk(path.join(root, "apps", "zen-mail"));
    expect(copies.length).toBeGreaterThanOrEqual(0);
  });

  // 2026-12-15: apps/zen-mail/gateway_rpc.mjs read gateway.auth.token raw and sent the "${NAME}" text, so every guard
  // answer from Zen Mail was refused ("token mismatch") from 2026-11-29 on. The scan above only compares copies that
  // exist; this one fails a script that reads the token from openclaw.json and has no copy at all.
  it("every script that reads the gateway token from openclaw.json resolves a ${NAME} reference", () => {
    const root = path.resolve(__dirname, "../..");
    const missing: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(mjs|js|cjs)$/.test(e.name) && !/\.test\./.test(e.name)) {
          const t = fs.readFileSync(p, "utf8");
          const readsToken = t.includes("openclaw.json") && /auth\?\.token/.test(t);
          if (readsToken && !t.includes("resolveConfigRef")) missing.push(path.relative(root, p));
        }
      }
    };
    walk(path.join(root, "scripts"));
    walk(path.join(root, "skills"));
    walk(path.join(root, "apps", "zen-mail"));
    expect(missing).toEqual([]);
  });
});
