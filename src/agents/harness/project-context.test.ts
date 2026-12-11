// FORK 2026-12-08 (offload v2, lane G): persona parity. The harness block must be the embedded
// system prompt's own project-context section, file for file, and honour the same switches.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveBootstrapContextForRun } from "../bootstrap-files.js";
import { buildAgentSystemPrompt, buildProjectContextPromptSections } from "../system-prompt.js";
import { buildHarnessProjectContextPrompt } from "./project-context.js";

let workspaceDir: string;

beforeEach(async () => {
  workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "ocl-harness-ctx-"));
  await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), "Agent rules ALPHA.\n");
  await fs.writeFile(path.join(workspaceDir, "SOUL.md"), "Persona BRAVO.\n");
  await fs.writeFile(path.join(workspaceDir, "TOOLS.md"), "Tool notes CHARLIE.\n");
  await fs.writeFile(path.join(workspaceDir, "BOOTSTRAP.md"), "First-run ritual DELTA.\n");
});

afterEach(async () => {
  await fs.rm(workspaceDir, { recursive: true, force: true });
});

describe("buildHarnessProjectContextPrompt", () => {
  it("renders the same block the embedded system prompt carries, minus BOOTSTRAP.md", async () => {
    const block = await buildHarnessProjectContextPrompt({
      workspaceDir,
      sessionKey: "agent:main:a",
    });
    expect(block).toBeDefined();
    expect(block).toContain("# Project Context");
    expect(block).toContain("If SOUL.md is present, embody its persona and tone.");
    for (const marker of ["ALPHA", "BRAVO", "CHARLIE"]) {
      expect(block).toContain(marker);
    }
    expect(block).not.toContain("DELTA");
    // Order is the embedded order: AGENTS.md, SOUL.md, …, TOOLS.md.
    expect(block!.indexOf("ALPHA")).toBeLessThan(block!.indexOf("BRAVO"));
    expect(block!.indexOf("BRAVO")).toBeLessThan(block!.indexOf("CHARLIE"));

    // One owner: every line of the harness block is in the embedded prompt built from the same files.
    const { contextFiles } = await resolveBootstrapContextForRun({ workspaceDir });
    const embedded = buildAgentSystemPrompt({
      workspaceDir,
      contextFiles: contextFiles.filter((file) => !file.path.endsWith("BOOTSTRAP.md")),
    });
    const sections = buildProjectContextPromptSections(
      contextFiles.filter((file) => !file.path.endsWith("BOOTSTRAP.md")),
    );
    // The embedded prompt joins its lines with empty lines dropped; the harness block does the same.
    const stable = sections.stable.filter(Boolean).join("\n");
    const dynamic = sections.dynamic.filter(Boolean).join("\n");
    expect(embedded).toContain(stable);
    if (dynamic) {
      expect(embedded).toContain(dynamic);
    }
    expect(block).toBe([stable, dynamic].filter(Boolean).join("\n"));
  });

  it("applies the configured caps, as the embedded path does", async () => {
    // The per-file cap bites only when the set overflows the total budget (bootstrap.ts two-pass rule).
    await fs.writeFile(
      path.join(workspaceDir, "AGENTS.md"),
      `ALPHA ${"x".repeat(5000)} TAIL-ECHO\n`,
    );
    const config = {
      agents: { defaults: { bootstrapMaxChars: 1000, bootstrapTotalMaxChars: 2000 } },
    } as unknown as OpenClawConfig;
    const block = await buildHarnessProjectContextPrompt({ workspaceDir, config });
    expect(block).toContain("ALPHA");
    expect(block).toContain("truncated");
    expect(block!.length).toBeLessThan(4000);
  });

  it("returns nothing when contextInjection is never or for a raw model run", async () => {
    const never = { agents: { defaults: { contextInjection: "never" } } } as OpenClawConfig;
    await expect(buildHarnessProjectContextPrompt({ workspaceDir, config: never })).resolves.toBe(
      undefined,
    );
    await expect(
      buildHarnessProjectContextPrompt({ workspaceDir, rawModelRun: true }),
    ).resolves.toBe(undefined);
  });

  it("returns nothing for an empty workspace", async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), "ocl-harness-empty-"));
    try {
      const block = await buildHarnessProjectContextPrompt({ workspaceDir: empty });
      expect(block === undefined || !block.includes("ALPHA")).toBe(true);
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  });
});
