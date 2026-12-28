import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const extraArgs = process.argv.slice(2);
const runner = path.resolve("scripts", "run-oxlint.mjs");

const prepareResult = spawnSync(
  process.execPath,
  [path.resolve("scripts", "prepare-extension-package-boundary-artifacts.mjs")],
  {
    stdio: "inherit",
    env: process.env,
  },
);

if (prepareResult.error) {
  throw prepareResult.error;
}
if ((prepareResult.status ?? 1) !== 0) {
  process.exit(prepareResult.status ?? 1);
}

const shards = [
  {
    name: "core",
    args: ["--tsconfig", "tsconfig.oxlint.core.json", "src", "ui", "packages"],
  },
  {
    name: "extensions",
    args: ["--tsconfig", "tsconfig.oxlint.extensions.json", "extensions"],
  },
  {
    name: "scripts",
    args: ["--tsconfig", "tsconfig.oxlint.scripts.json", "scripts"],
  },
];

// A type-aware shard peaks near 6.5 GiB (tsgolint). Two at once broke the Spark minion's 14 GiB cap
// (kernel OOM kills 2026-12-27 22:29 and 22:43), so only as many shards run together as the memory
// left in this process's cgroup (or the host) allows. OPENCLAW_OXLINT_SHARD_JOBS forces the count.
const shardGib = Number(process.env.OPENCLAW_OXLINT_SHARD_GIB) || 7;
const forcedJobs = Number.parseInt(process.env.OPENCLAW_OXLINT_SHARD_JOBS ?? "", 10);
// Only Linux is measured: macOS freemem leaves out inactive pages and would serialise for no reason.
const budget = process.platform === "linux" ? memoryBudgetBytes() : Infinity;
const fit = Math.floor(budget / (shardGib * 2 ** 30));
const jobs =
  forcedJobs > 0
    ? Math.min(forcedJobs, shards.length)
    : Number.isFinite(budget)
      ? Math.max(1, Math.min(shards.length, Number.isFinite(fit) ? fit : 1))
      : shards.length;
if (jobs < shards.length) {
  console.error(
    `[oxlint] ${jobs} of ${shards.length} shards at a time (${(budget / 2 ** 30).toFixed(1)} GiB free, ${shardGib} GiB per shard)`,
  );
}

const results = new Array(shards.length);
let next = 0;
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (next < shards.length) {
      const index = next++;
      results[index] = await runShard(shards[index]);
    }
  }),
);
process.exitCode = results.find((status) => status !== 0) ?? 0;

function memoryBudgetBytes() {
  let free = os.freemem();
  try {
    // cgroup v2: the job's own group may carry no memory controller, so walk up to every limit.
    let dir = readFileSync("/proc/self/cgroup", "utf8").match(/^0::(.*)$/m)?.[1];
    while (dir) {
      const base = path.posix.join("/sys/fs/cgroup", dir);
      const max = readCgroupFile(base, "memory.max");
      if (max && max !== "max") {
        const limit = Number(max);
        const current = Number(readCgroupFile(base, "memory.current"));
        const stat = readCgroupFile(base, "memory.stat") ?? "";
        const reclaimable = Number(stat.match(/^inactive_file (\d+)$/m)?.[1] ?? 0);
        // A limit whose usage cannot be read counts as no room: one shard at a time.
        free =
          Number.isFinite(limit) && Number.isFinite(current) && current > 0
            ? Math.min(free, limit - Math.max(0, current - reclaimable))
            : 0;
      }
      dir = dir === "/" ? "" : path.posix.dirname(dir);
    }
  } catch {
    // No cgroup v2 here (macOS, Windows): the host's free memory stands.
  }
  return free;
}

function readCgroupFile(base, name) {
  try {
    return readFileSync(path.posix.join(base, name), "utf8").trim();
  } catch {
    return null;
  }
}

async function runShard(shard) {
  console.error(`[oxlint:${shard.name}] starting`);
  const child = spawn(process.execPath, [runner, ...shard.args, ...extraArgs], {
    stdio: "inherit",
    env: {
      ...process.env,
      OPENCLAW_OXLINT_SKIP_LOCK: "1",
      OPENCLAW_OXLINT_SKIP_PREPARE: "1",
    },
  });

  return await new Promise((resolve) => {
    child.once("error", (error) => {
      console.error(error);
      resolve(1);
    });
    child.once("close", (status) => {
      console.error(`[oxlint:${shard.name}] finished`);
      resolve(status ?? 1);
    });
  });
}
