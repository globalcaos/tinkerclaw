/**
 * FORK 2026-12-24: the points that a start of the gateway adds to the GitHub graphs.
 *
 * Starts the real poller subsystem on a temp store, with a fake clock and a fake GitHub.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveControlPanelConfig } from "../paths.js";
import { closeDb } from "../store/db.js";
import { addMetric, queryObservations } from "../store/observations.js";
import { configurePollerCredentials } from "./credentials.js";
import { resetPollerStateForTests, startPollerSubsystem } from "./index.js";

const NOW = Date.UTC(2026, 11, 22, 9);
const at = (day: number, hour = 0) => Date.UTC(2026, 11, day, hour);

let dataDir: string;
let cfg: ReturnType<typeof resolveControlPanelConfig>;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-boot-test-"));
  cfg = resolveControlPanelConfig({ dataDir, credentials: { githubToken: "fake-token" } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  configurePollerCredentials({});
  closeDb();
  resetPollerStateForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** One start of the gateway, until its background work is done. */
async function boot(): Promise<void> {
  const said: string[] = [];
  const log = { info: (m: string) => said.push(m), warn: (m: string) => said.push(m) };
  const { stop } = startPollerSubsystem(cfg, log);
  await vi.waitFor(() => expect(said.join("\n")).toContain("[pulse-panel] backfilled"));
  stop();
}

const points = (id: string) =>
  queryObservations(cfg, { metric_id: id })
    .map((o) => [o.ts, o.value])
    .toSorted(([a], [b]) => a - b);

it("a star that is taken back does not lower the days on which it was there", async () => {
  let stars = [at(2), at(3), at(4)];
  vi.stubGlobal("fetch", async (url: string) =>
    Response.json(
      url.includes("/stargazers")
        ? stars.map((ts) => ({ starred_at: new Date(ts).toISOString() }))
        : { stargazers_count: stars.length, created_at: new Date(at(1)).toISOString() },
    ),
  );
  addMetric(cfg, { id: "stars", class: "SNAPSHOT", source: "github.stargazers:owner/repo" });
  const curve = [
    [at(1), 0],
    [at(2), 1],
    [at(3), 2],
    [at(4), 3],
  ];
  await boot();
  expect(points("stars")).toEqual(curve);

  stars = [at(3), at(4), at(20), at(20)]; // the first one is gone, and two came in the same second
  await boot();
  expect(points("stars")).toEqual([...curve, [at(20), 4]]);
});

it("the commits of today are left to the poller: no point lies in the future", async () => {
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const history = {
      pageInfo: { hasNextPage: false },
      nodes: [at(20, 15), at(21, 8), at(22, 7)].map((ts) => ({
        committedDate: new Date(ts).toISOString(),
      })),
    };
    return Response.json({
      data: init.body.includes("viewer")
        ? { viewer: { id: "u1" } }
        : { repository: { defaultBranchRef: { target: { history } } } },
    });
  });
  addMetric(cfg, {
    id: "commits",
    class: "SNAPSHOT",
    source: "github.activity:commits:owner/repo",
  });
  await boot();
  expect(points("commits")).toEqual([
    [at(20, 12), 1],
    [at(21, 12), 1],
  ]);
});
