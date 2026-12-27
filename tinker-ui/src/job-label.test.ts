import { describe, expect, it } from "vitest";
import { looksLikeCommand, readableJobLabel } from "./job-label.js";

describe("readableJobLabel", () => {
  it("keeps a label a person gave", () => {
    expect(readableJobLabel("Wenlow · Check rock placement", "x")).toBe(
      "Wenlow · Check rock placement",
    );
    expect(readableJobLabel("Spark: pull Qwen4 (36 GB)", "x")).toBe("Spark: pull Qwen4 (36 GB)");
    expect(readableJobLabel("find the dead chats", "x")).toBe("find the dead chats");
    expect(readableJobLabel("Rebuild develop and restart", "x")).toBe(
      "Rebuild develop and restart",
    );
    expect(readableJobLabel("Close open Tinker addresses; finish two ClawHub listings", "x")).toBe(
      "Close open Tinker addresses; finish two ClawHub listings",
    );
  });

  it("falls back to the id when there is no label", () => {
    expect(readableJobLabel("", "rebuild-x")).toBe("rebuild-x");
    expect(readableJobLabel(undefined, "rebuild-x")).toBe("rebuild-x");
  });

  it("names a command line by the script it runs", () => {
    expect(
      readableJobLabel(
        "cd /home/user/.local/state/jarvis-scratch/keep/sw && node /home/user/src/tinkerclaw/scripts/openclaw-orchestrate.mjs --script-file plan.js",
        "b1",
      ),
    ).toBe("Shell job: openclaw-orchestrate");
    expect(readableJobLabel("python3 -I ~/x/pi-mem-report.py 3", "b2")).toBe(
      "Shell job: pi-mem-report",
    );
    expect(readableJobLabel("FOO=1 timeout 600 bash ./run.sh", "b3")).toBe("Shell job: run");
    expect(readableJobLabel("for i in $(seq 1 9); do sleep 5; done", "b4")).toBe("Shell job: for");
  });

  it("prefers the command's own --label, then --id", () => {
    expect(
      readableJobLabel(
        'node longjob.mjs run --id rb-x --label "Rebuild for the titles" --cmd "x"',
        "b",
      ),
    ).toBe("Rebuild for the titles");
    expect(readableJobLabel("node longjob.mjs run --id rebuild-titles --cmd x", "b")).toBe(
      "rebuild-titles",
    );
  });

  it("tells commands from descriptions", () => {
    expect(looksLikeCommand("cd /tmp")).toBe(true);
    expect(looksLikeCommand("git log --oneline")).toBe(true);
    expect(looksLikeCommand("Watch the gateway log")).toBe(false);
    expect(looksLikeCommand("make sure the page loads")).toBe(false);
  });
});
