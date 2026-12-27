import { describe, expect, it } from "vitest";
import { runWorkflowScript } from "./workflow-script-harness.js";

const drafted = ({ label }: { label: string }) => ({
  folder: label.replace("publish:", ""),
  ok: true,
});

describe("publish-paper-summary workflow", () => {
  const publish = (folders: unknown) =>
    runWorkflowScript("writing/publish-paper-summary.workflow.js", { folders }, drafted);

  it("drafts one post per paper when a folder is named twice", async () => {
    const run = await publish(["J2_instant_recall", "J3_sleep", "J2_instant_recall"]);
    expect(run.calls.map((c) => c.label)).toEqual([
      "publish:J2_instant_recall",
      "publish:J3_sleep",
    ]);
    expect(run.result).toMatchObject({ failed: [] });
  });

  it("starts nothing without folders", async () => {
    for (const folders of [undefined, [], "J2_instant_recall"]) {
      const run = await publish(folders);
      expect(run.calls).toEqual([]);
      expect(run.result).toMatchObject({ error: expect.stringContaining("no folders") });
    }
  });

  it.each([
    ["the read-only mode of its sister script", { mode: "triage", folders: ["J2_instant_recall"] }],
    ["an option it does not have", { folders: ["J2_instant_recall"], dryRun: true }],
    ["a misspelled name for the folders", { folder: ["J2_instant_recall"] }],
    ["a blank name", { folders: ["J2_instant_recall", ""] }],
    ["a name that is no text", { folders: ["J2_instant_recall", null] }],
    ["a folder outside the papers", { folders: ["J2_instant_recall", "../notes"] }],
    ["text that is not JSON", "{folders:[J2_instant_recall]}"],
    ["a list", ["J2_instant_recall"]],
  ])("starts nothing and says why on %s", async (_name, args) => {
    const script = "writing/publish-paper-summary.workflow.js";
    const run = await runWorkflowScript(script, args, drafted);
    expect(run.calls).toEqual([]);
    expect(run.result).toEqual({ error: expect.any(String) });
  });

  it("takes the post's image from the figures its manuscript shows", async () => {
    // A batch build keeps a version's figures in images/<version>/, so images/*.png holds the ones of earlier versions.
    const { calls } = await publish(["J8_curiosity"]);
    const rule = /^MAIN image = .*$/m.exec(calls[0].prompt)?.[0] ?? "";
    expect(rule).toContain("the manuscript refers to");
    expect(rule).toContain("images/<version>/");
    expect(rule).not.toContain("*.png");
  });

  it("has the agent choose the manuscript by version, undated ones too, and stop without its PDF", async () => {
    const { calls } = await publish(["J8_curiosity"]);
    const [choose, assets] = calls[0].prompt.split(/^== STEP /m).slice(1);
    expect(choose).toMatch(/undated/i);
    expect(choose).not.toMatch(/highest-version dated source/);
    expect(assets).toMatch(/no PDF of that version/i);
    expect(assets).toMatch(/ok: ?false/);
  });
});

describe("papers-staleness-audit workflow", () => {
  it("tells pending notes by their entries, not by the date of the file", async () => {
    const run = await runWorkflowScript(
      "writing/papers-staleness-audit.workflow.js",
      undefined,
      () => ({
        rows: [],
        summary: "",
      }),
    );
    const { prompt, opts } = run.calls[0];
    const rule = /pendingNotes \(([^)]*)\)/.exec(prompt)?.[1] ?? "";
    expect(rule).toMatch(/entry/);
    expect(rule).toMatch(/stub/);
    expect(rule).not.toMatch(/mtime NEWER/);
    expect(JSON.stringify(opts.schema)).not.toContain("newer than latest version");
  });
});
