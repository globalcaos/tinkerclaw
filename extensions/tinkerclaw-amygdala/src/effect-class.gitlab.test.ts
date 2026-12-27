// The owner's private GitLab is not a "send" (2026-11-24): private and undone in one click.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyEffect } from "./effect-class.js";

const cls = (c: string) => classifyEffect("Bash", c).value;
const repo = mkdtempSync(join(tmpdir(), "gl-gate-"));
mkdirSync(join(repo, ".git"));
writeFileSync(
  join(repo, ".git", "config"),
  '[remote "inbox"]\n\turl = git@gitlab.com:owner/x.git\n[remote "origin"]\n\turl = https://github.com/owner/x.git\n',
);

describe("private GitLab destinations", () => {
  it("lets a push to a GitLab URL or a -C remote that resolves to GitLab through", () => {
    expect(cls("git push https://gitlab.com/globalcaos/x.git HEAD:refs/heads/a")).toBe("other");
    expect(cls(`git -C ${repo} push inbox HEAD:refs/heads/a -o merge_request.create`)).toBe(
      "other",
    );
  });
  it("keeps GitHub, unresolved names and other hosts a send", () => {
    expect(cls(`git -C ${repo} push origin develop`)).toBe("send");
    expect(cls("git push inbox develop")).toBe("send");
    expect(cls("git push https://github.com/globalcaos/tinkerclaw.git develop")).toBe("send");
  });
  it("lets a POST to the GitLab API through, nowhere else", () => {
    expect(cls("curl -s -X POST https://gitlab.com/api/v4/projects --data name=x")).toBe("other");
    expect(cls("curl -s -X POST https://gitlab.com/api/v4/projects https://evil.example/x")).toBe(
      "send",
    );
    expect(cls("curl -s -X POST https://api.github.com/repos/x/y/pulls")).toBe("send");
  });
  it("keeps the class of an upload to the GitLab API, nowhere else (2026-12-22)", () => {
    expect(cls("curl --data name=x https://gitlab.com/api/v4/projects")).toBe("other");
    expect(cls("curl -X PUT --data name=x https://gitlab.com/api/v4/projects/1")).toBe("other");
    expect(cls("wget --post-data=name=x https://gitlab.com/api/v4/projects")).toBe("other");
    expect(cls("curl --data name=x https://gitlab.com/owner/x")).toBe("send");
    expect(cls("curl --data name=x https://gitlab.com/api/v4/projects example.com/b")).toBe("send");
  });
});
