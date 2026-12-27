/**
 * FORK 2026-09-10 — GitHub activity buckets are the series the owner asked for
 * (when he pushed, and how much). The GraphQL fetch is mocked at the seam;
 * these specs pin the grouping / gap-fill that the Pulse graph actually plots.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { configurePollerCredentials } from "./credentials.js";
import {
  bucketCommits,
  dayNoonUtc,
  fillDayGaps,
  githubActivityDaily,
  parseActivityArgs,
} from "./github-activity.js";

const DAY = 86_400_000;

describe("parseActivityArgs", () => {
  it("splits metric and owner/repo", () => {
    expect(parseActivityArgs("commits:globalcaos/tinkerclaw")).toEqual({
      metric: "commits",
      owner: "globalcaos",
      repo: "tinkerclaw",
    });
  });
  it("rejects a missing metric or a nested path", () => {
    expect(() => parseActivityArgs("globalcaos/tinkerclaw")).toThrow(/github.activity needs/);
    expect(() => parseActivityArgs("commits:globalcaos/tinkerclaw/extra")).toThrow(
      /github.activity needs/,
    );
  });
  it("rejects a repository without its owner instead of asking for another one", () => {
    expect(() => parseActivityArgs("commits:monorepo")).toThrow(/github.activity needs/);
  });
});

describe("githubActivityDaily", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    configurePollerCredentials({});
  });

  it("asks GitHub once for the three metrics of one repository", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 5, 15, 10) });
    configurePollerCredentials({ githubToken: "test-token" });
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const { query } = JSON.parse(init.body) as { query: string };
      asked.push(query.includes("viewer") ? "viewer" : "history");
      const history = {
        pageInfo: { hasNextPage: false },
        nodes: [{ committedDate: "2026-06-15T08:00:00Z", additions: 7, deletions: 2 }],
      };
      const data = query.includes("viewer")
        ? { viewer: { id: "u1" } }
        : { repository: { defaultBranchRef: { target: { history } } } };
      return Response.json({ data });
    });
    const values: number[] = [];
    for (const metric of ["commits", "additions", "deletions"]) {
      values.push(await githubActivityDaily(`${metric}:owner/repo`));
      vi.setSystemTime(Date.now() + 5); // the pollers run one after another
    }
    expect(values).toEqual([1, 7, 2]);
    expect(asked).toEqual(["viewer", "history"]);
  });

  it("counts the commits of the new account after the token was changed", async () => {
    const authors: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      async (_url: string, init: { body: string; headers: { Authorization: string } }) => {
        const { query, variables } = JSON.parse(init.body) as {
          query: string;
          variables: { authorId?: string };
        };
        if (query.includes("viewer")) {
          return Response.json({ data: { viewer: { id: `id of ${init.headers.Authorization}` } } });
        }
        authors.push(variables.authorId);
        return Response.json({ data: { repository: null } });
      },
    );
    for (const githubToken of ["token-a", "token-b"]) {
      configurePollerCredentials({ githubToken });
      await githubActivityDaily(`commits:owner/repo-${githubToken}`);
    }
    expect(authors).toEqual(["id of Bearer token-a", "id of Bearer token-b"]);
  });
});

describe("dayNoonUtc + bucketCommits", () => {
  it("collapses two commits on the same UTC day and sums lines", () => {
    const days = bucketCommits([
      { committedDate: "2026-09-08T10:06:56Z", additions: 10, deletions: 1 },
      { committedDate: "2026-09-08T13:04:23Z", additions: 21, deletions: 3 },
      { committedDate: "2026-09-09T20:49:04Z", additions: 107, deletions: 75 },
    ]);
    expect(days).toHaveLength(2);
    expect(days[0]).toEqual({
      ts: dayNoonUtc("2026-09-08T00:00:00Z"),
      commits: 2,
      additions: 31,
      deletions: 4,
    });
    expect(days[1].commits).toBe(1);
    expect(days[1].additions).toBe(107);
  });
});

describe("fillDayGaps", () => {
  it("inserts zero days so the line sits on the floor between bursts", () => {
    const a = dayNoonUtc("2026-09-07T12:00:00Z");
    const b = a + 2 * DAY;
    const filled = fillDayGaps(
      [
        { ts: a, commits: 2, additions: 10, deletions: 1 },
        { ts: b, commits: 1, additions: 5, deletions: 0 },
      ],
      b,
    );
    expect(filled).toHaveLength(3);
    expect(filled[1]).toEqual({ ts: a + DAY, commits: 0, additions: 0, deletions: 0 });
    expect(filled[0].commits).toBe(2);
    expect(filled[2].commits).toBe(1);
  });
});
