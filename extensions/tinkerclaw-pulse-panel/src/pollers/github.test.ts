import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchStargazerTimeline, githubStargazers } from "./github.js";

/** GitHub with one repository that has `stars` stars, one per minute. */
function stubGithub(stars: number): string[] {
  const pages: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.includes("/stargazers")) {
      return Response.json({ stargazers_count: stars, created_at: "2026-01-01T00:00:00Z" });
    }
    const page = Number(new URL(url).searchParams.get("page"));
    pages.push(String(page));
    const from = (page - 1) * 100;
    return Response.json(
      Array.from({ length: Math.max(0, Math.min(100, stars - from)) }, (_, i) => ({
        starred_at: new Date(Date.UTC(2026, 0, 2, 0, from + i)).toISOString(),
      })),
    );
  });
  return pages;
}

describe("fetchStargazerTimeline", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads every page of the stars", async () => {
    stubGithub(250);
    expect((await fetchStargazerTimeline("owner/small")).starredAtMs).toHaveLength(250);
  });

  it("says that a repository has too many stars instead of returning the first 2000 as all", async () => {
    const pages = stubGithub(2500);
    await expect(fetchStargazerTimeline("owner/large")).rejects.toThrow(/2500 stars/);
    expect(pages).toEqual([]);
  });
});

it("rejects a path below a repository instead of asking for the repository", async () => {
  await expect(githubStargazers("owner/repo/issues")).rejects.toThrow(/expected "owner\/repo"/);
});
