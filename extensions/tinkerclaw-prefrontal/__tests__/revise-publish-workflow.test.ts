import { describe, expect, it } from "vitest";
import { runWorkflowScript, type AgentCall } from "./workflow-script-harness.js";

const SCRIPT = "writing/revise-publish-jseries.workflow.js";
const NEW_MD = "/papers/J4_sample/2026-01-05-sample-v2.1.md";

/** A folder listing, a triage answer that finds work, then a revision and a build that succeed. */
function reply(folders: string[]) {
  return (call: AgentCall): unknown => {
    if (call.label.startsWith("triage:")) {
      const folder = call.label.slice("triage:".length);
      return { folder, codename: "SAMPLE", latestMd: "", status: "actionable", summary: "notes" };
    }
    if (call.label.startsWith("revise:")) {
      return { folder: "J4_sample", newMdPath: NEW_MD, changesSummary: "tightened" };
    }
    if (call.label.startsWith("compile:")) {
      return { folder: "J4_sample", ok: true };
    }
    return { folders };
  };
}

const labels = (calls: AgentCall[], prefix: string) =>
  calls.filter((c) => c.label.startsWith(prefix)).map((c) => c.label.slice(prefix.length));

describe("revise-publish-jseries workflow: arguments", () => {
  it.each([
    ["a misspelled mode", { mode: "traige" }],
    ["a mode with other case", { mode: "Full", folders: ["J4_sample"] }],
    ["an empty mode", { mode: "" }],
    ["a mode that is not text", { mode: true }],
    ["a misspelled mode sent as text", '{"mode":"traige"}'],
    ["text that is not JSON", '{"mode":"full", folders:[J4_sample]}'],
    ["a bare word", "full"],
    ["a list", ["J4_sample"]],
    ["folders that are not a list", { mode: "full", folders: "J4_sample" }],
    ["an empty list of folders", { mode: "full", folders: [] }],
    ["empty text for the folders", { mode: "full", folders: "" }],
    ["a folder outside the papers", { mode: "full", folders: ["../notes"] }],
    ["a misspelled name for the folders", { mode: "full", folder: ["J4_sample"] }],
    ["the folders' name with other case", { mode: "full", Folders: ["J4_sample"] }],
    ["folders that came out as null", { mode: "full", folders: null }],
    ["an option it does not have", { mode: "full", folders: ["J4_sample"], dryRun: true }],
  ])("stops before any agent on %s", async (_name, args) => {
    const calls: AgentCall[] = [];
    await expect(runWorkflowScript(SCRIPT, args, reply(["J4_sample"]), calls)).rejects.toThrow(
      /revise-publish-jseries/,
    );
    expect(calls).toEqual([]);
  });

  it.each([
    ["no arguments", undefined],
    ["triage", { mode: "triage" }],
    ["triage sent as text", '{"mode":"triage"}'],
  ])("only reads with %s", async (_name, args) => {
    const run = await runWorkflowScript(SCRIPT, args, reply(["J4_sample"]));
    expect(labels(run.calls, "triage:")).toEqual(["J4_sample"]);
    expect(labels(run.calls, "revise:")).toEqual([]);
    expect(run.result).toMatchObject({ mode: "triage", actionableFolders: ["J4_sample"] });
  });
});

describe("revise-publish-jseries workflow: which papers", () => {
  it("triages every numbered paper folder on disk, also one added later", async () => {
    const onDisk = ["J21_new_paper/", "J2_first", "/papers/J2_first/", "README.md", "J9_x"];
    const run = await runWorkflowScript(SCRIPT, { mode: "triage" }, reply(onDisk));
    expect(labels(run.calls, "triage:")).toEqual(["J2_first", "J9_x", "J21_new_paper"]);
  });

  it("says so when no paper folder was found, instead of reporting nothing to do", async () => {
    await expect(runWorkflowScript(SCRIPT, { mode: "triage" }, reply([]))).rejects.toThrow(
      /no paper folder/i,
    );
  });

  it("triages only the folders it was given", async () => {
    const args = { mode: "triage", folders: ["J4_sample"] };
    const run = await runWorkflowScript(SCRIPT, args, reply(["J4_sample", "J9_x"]));
    expect(run.calls.map((c) => c.label)).toEqual(["triage:J4_sample"]);
  });

  it("revises a folder that was named twice only once", async () => {
    const args = { mode: "full", folders: ["J4_sample", "J4_sample"] };
    const run = await runWorkflowScript(SCRIPT, args, reply([]));
    expect(run.calls.map((c) => c.label)).toEqual(["revise:J4_sample", "compile:J4_sample"]);
  });
});

describe("revise-publish-jseries workflow: from the triage to the build", () => {
  // The prompt names a path, so some agents answer with the path instead of the name.
  it.each(["J4_sample", "~/Documents/AI_reports/Papers/J4_sample"])(
    "builds the papers a triage found, when its agent called the folder %s",
    async (folder) => {
      const answer = (call: AgentCall) =>
        call.label.startsWith("triage:")
          ? { folder, codename: "SAMPLE", latestMd: "", status: "actionable", summary: "notes" }
          : reply(["J4_sample"])(call);
      const triage = await runWorkflowScript(SCRIPT, { mode: "triage" }, answer);
      const { actionableFolders } = triage.result as { actionableFolders: string[] };
      expect(actionableFolders).toEqual(["J4_sample"]);
      const args = { mode: "full", folders: actionableFolders };
      const full = await runWorkflowScript(SCRIPT, args, answer);
      expect(full.calls.map((c) => c.label)).toEqual(["revise:J4_sample", "compile:J4_sample"]);
    },
  );
});

describe("revise-publish-jseries workflow: what a build may touch", () => {
  const compilePrompt = async () => {
    const args = { mode: "full", folders: ["J4_sample"] };
    const run = await runWorkflowScript(SCRIPT, args, reply([]));
    return run.calls.find((c) => c.label === "compile:J4_sample")?.prompt ?? "";
  };

  it("writes figures to a folder of the new version and leaves earlier ones alone", async () => {
    const prompt = await compilePrompt();
    expect(prompt).toContain("images/2026-01-05-sample-v2.1/<name>.png");
    expect(prompt).not.toMatch(/delete the old/i);
    expect(prompt).not.toContain("J4_sample/images/<name>.png");
  });

  it("archives the notes under the new version's name and never over another archive", async () => {
    const prompt = await compilePrompt();
    expect(prompt).toContain("improvement_notes.incorporated-2026-01-05-sample-v2.1.md");
    expect(prompt).not.toContain("incorporated-$(date +%F).md");
    expect(prompt).toMatch(/mv -n/);
  });
});
