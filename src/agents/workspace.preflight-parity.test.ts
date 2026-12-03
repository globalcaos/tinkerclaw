import syncFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openBoundaryFile, openBoundaryFileSync } from "../infra/boundary-file-read.js";
import { makeTempWorkspace } from "../test-helpers/workspace.js";
import {
  __workspaceTesting,
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_IDENTITY_FILENAME,
  DEFAULT_SOUL_FILENAME,
  ensureAgentWorkspace,
  loadWorkspaceBootstrapFiles,
  resolveWorkspaceBootstrapStatus,
} from "./workspace.js";

// FORK 2026-11-29 (perf/preflight): the pre-flight reads became synchronous; these hold them to the
// answers of the code they replaced, before and after their inputs change.

const STATE = [".openclaw", "workspace-state.json"] as const;

/** The status check as it was before perf/preflight (fs/promises), kept as the reference. */
async function referenceBootstrapStatus(dir: string): Promise<"pending" | "complete"> {
  let setupCompletedAt: string | undefined;
  try {
    const raw = await fs.readFile(path.join(dir, ...STATE), "utf-8");
    try {
      const parsed = JSON.parse(raw) as {
        setupCompletedAt?: unknown;
        onboardingCompletedAt?: unknown;
      };
      const pick = (value: unknown) => (typeof value === "string" ? value : undefined);
      setupCompletedAt =
        parsed && typeof parsed === "object"
          ? (pick(parsed.setupCompletedAt) ?? pick(parsed.onboardingCompletedAt))
          : undefined;
    } catch {
      setupCompletedAt = undefined;
    }
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      throw err;
    }
  }
  if (setupCompletedAt?.trim()) {
    return "complete";
  }
  try {
    await fs.access(path.join(dir, DEFAULT_BOOTSTRAP_FILENAME));
    return "pending";
  } catch {
    return "complete";
  }
}

async function writeState(dir: string, raw: string | null): Promise<void> {
  const statePath = path.join(dir, ...STATE);
  if (raw === null) {
    await fs.rm(statePath, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, raw, "utf-8");
}

async function snapshot(dir: string): Promise<string> {
  const rows: string[] = [];
  const walk = async (current: string) => {
    for (const entry of (await fs.readdir(current, { withFileTypes: true })).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        rows.push(`${path.relative(dir, full)}/`);
        await walk(full);
      } else {
        const stat = await fs.lstat(full);
        rows.push(
          `${path.relative(dir, full)} ${stat.size} ${stat.mtimeMs} ${await fs.readFile(full, "utf-8")}`,
        );
      }
    }
  };
  await walk(dir);
  return rows.join("\n");
}

const tempRoots: string[] = [];
afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

describe("workspace pre-flight reads keep their answers", () => {
  it("bootstrap status matches the async reference in every state", async () => {
    const dir = await makeTempWorkspace("openclaw-preflight-status-");
    const bootstrapPath = path.join(dir, DEFAULT_BOOTSTRAP_FILENAME);
    const states: Array<{ state: string | null; bootstrap: boolean }> = [
      { state: null, bootstrap: false },
      { state: null, bootstrap: true },
      { state: '{"version":1,"setupCompletedAt":"2026-01-01T00:00:00.000Z"}', bootstrap: true },
      { state: '{"version":1,"bootstrapSeededAt":"2026-01-01T00:00:00.000Z"}', bootstrap: true },
      { state: '{"version":1,"setupCompletedAt":"   "}', bootstrap: true },
      {
        state: '{"setupCompletedAt":"","onboardingCompletedAt":"2026-01-01T00:00:00.000Z"}',
        bootstrap: true,
      },
      { state: '{"onboardingCompletedAt":"2026-01-01T00:00:00.000Z"}', bootstrap: true },
      { state: "{not json", bootstrap: true },
      { state: "{not json", bootstrap: false },
      { state: "null", bootstrap: true },
    ];
    for (const { state, bootstrap } of states) {
      await writeState(dir, state);
      if (bootstrap) {
        await fs.writeFile(bootstrapPath, "# BOOTSTRAP\n", "utf-8");
      } else {
        await fs.rm(bootstrapPath, { force: true });
      }
      await expect(
        resolveWorkspaceBootstrapStatus(dir),
        JSON.stringify({ state, bootstrap }),
      ).resolves.toBe(await referenceBootstrapStatus(dir));
    }
  });

  it("bootstrap status still rejects on a read error other than ENOENT", async () => {
    const dir = await makeTempWorkspace("openclaw-preflight-status-err-");
    // A directory where the state file should be: EISDIR from both readers.
    await fs.mkdir(path.join(dir, ...STATE), { recursive: true });
    await expect(referenceBootstrapStatus(dir)).rejects.toThrow();
    await expect(resolveWorkspaceBootstrapStatus(dir)).rejects.toThrow();
  });

  it("the sync boundary open accepts and rejects the same bootstrap files as the async one", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-preflight-boundary-"));
    tempRoots.push(root);
    const dir = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(dir, DEFAULT_SOUL_FILENAME), "soul", "utf-8");
    await fs.writeFile(path.join(outside, "secret.md"), "secret", "utf-8");
    await fs.symlink(path.join(outside, "secret.md"), path.join(dir, DEFAULT_AGENTS_FILENAME));
    await fs.writeFile(path.join(outside, "linked.md"), "linked", "utf-8");
    try {
      await fs.link(path.join(outside, "linked.md"), path.join(dir, DEFAULT_IDENTITY_FILENAME));
    } catch {
      // A filesystem without hard links still checks the other cases.
    }
    for (const name of [
      DEFAULT_SOUL_FILENAME,
      DEFAULT_AGENTS_FILENAME,
      DEFAULT_IDENTITY_FILENAME,
      "USER.md",
    ]) {
      const params = {
        absolutePath: path.join(dir, name),
        rootPath: dir,
        boundaryLabel: "workspace root",
        maxBytes: 2 * 1024 * 1024,
      };
      const asyncResult = await openBoundaryFile(params);
      const syncResult = openBoundaryFileSync(params);
      for (const result of [asyncResult, syncResult]) {
        if (result.ok) {
          syncFs.closeSync(result.fd);
        }
      }
      expect(
        syncResult.ok
          ? { ok: true, path: syncResult.path }
          : { ok: false, reason: syncResult.reason },
        name,
      ).toEqual(
        asyncResult.ok
          ? { ok: true, path: asyncResult.path }
          : { ok: false, reason: asyncResult.reason },
      );
    }
    const files = await loadWorkspaceBootstrapFiles(dir);
    expect(files.find((file) => file.name === DEFAULT_SOUL_FILENAME)).toMatchObject({
      missing: false,
      content: "soul",
    });
    expect(files.find((file) => file.name === DEFAULT_AGENTS_FILENAME)?.missing).toBe(true);
  });

  it("ensureAgentWorkspace's fast answer equals the full path's, and the full path would write nothing", async () => {
    const dir = await makeTempWorkspace("openclaw-preflight-ensure-");
    // The first call takes the full path: it seeds the templates and loads them in this process.
    await ensureAgentWorkspace({ dir, ensureBootstrapFiles: true });
    await writeState(dir, '{"version":1,"setupCompletedAt":"2026-01-01T00:00:00.000Z"}');
    await fs.rm(path.join(dir, DEFAULT_BOOTSTRAP_FILENAME), { force: true });

    const fast = __workspaceTesting.settledWorkspaceResult(dir);
    expect(fast).not.toBeNull();
    const before = await snapshot(dir);
    const full = await __workspaceTesting.ensureAgentWorkspaceFull({
      dir,
      ensureBootstrapFiles: true,
    });
    expect(await snapshot(dir)).toBe(before);
    expect(fast).toEqual(full);
    await expect(ensureAgentWorkspace({ dir, ensureBootstrapFiles: true })).resolves.toEqual(full);

    // BOOTSTRAP.md present and never seeded: the full path writes bootstrapSeededAt, so no fast answer.
    await fs.writeFile(path.join(dir, DEFAULT_BOOTSTRAP_FILENAME), "# BOOTSTRAP\n", "utf-8");
    expect(__workspaceTesting.settledWorkspaceResult(dir)).toBeNull();
    await ensureAgentWorkspace({ dir, ensureBootstrapFiles: true });
    const seeded = JSON.parse(await fs.readFile(path.join(dir, ...STATE), "utf-8")) as {
      bootstrapSeededAt?: string;
    };
    expect(seeded.bootstrapSeededAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
    // Seeded now: settled again, and the full path still agrees.
    expect(__workspaceTesting.settledWorkspaceResult(dir)).toEqual(
      await __workspaceTesting.ensureAgentWorkspaceFull({ dir, ensureBootstrapFiles: true }),
    );

    // A template deleted: no fast answer, and the full path recreates it.
    await fs.rm(path.join(dir, DEFAULT_SOUL_FILENAME));
    expect(__workspaceTesting.settledWorkspaceResult(dir)).toBeNull();
    await ensureAgentWorkspace({ dir, ensureBootstrapFiles: true });
    await expect(fs.access(path.join(dir, DEFAULT_SOUL_FILENAME))).resolves.toBeUndefined();

    // Legacy state (migrated by the full path) and a missing directory: no fast answer.
    await writeState(dir, '{"onboardingCompletedAt":"2026-01-01T00:00:00.000Z"}');
    expect(__workspaceTesting.settledWorkspaceResult(dir)).toBeNull();
    expect(__workspaceTesting.settledWorkspaceResult(path.join(dir, "missing"))).toBeNull();
  });
});
