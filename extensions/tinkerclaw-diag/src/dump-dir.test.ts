import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareDumpDir, UnsafeDumpDirError, writeDump } from "./dump-dir.js";

describe.skipIf(process.platform === "win32")("dump folder", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "diag-dump-"));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("creates a closed folder and a closed file", async () => {
    const dir = path.join(root, "new");
    const file = await writeDump(dir, "cpu-1.cpuprofile", "{}");
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("closes its own folder when it was left open", async () => {
    const dir = path.join(root, "open");
    await fs.mkdir(dir);
    await fs.chmod(dir, 0o777);
    await prepareDumpDir(dir);
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
  });

  it("refuses a link in place of the folder", async () => {
    const target = path.join(root, "elsewhere");
    await fs.mkdir(target);
    const dir = path.join(root, "link");
    await fs.symlink(target, dir);
    await expect(writeDump(dir, "cpu-1.cpuprofile", "{}")).rejects.toThrow(UnsafeDumpDirError);
    expect(await fs.readdir(target)).toEqual([]);
  });

  it("refuses a folder of another user", async () => {
    const other = (process.getuid?.() ?? 0) + 1;
    await expect(prepareDumpDir(root, other)).rejects.toThrow("belongs to another user");
  });

  it("never writes over a file or through a link with the same name", async () => {
    const dir = path.join(root, "d");
    const victim = path.join(root, "victim");
    await fs.mkdir(dir);
    await fs.writeFile(victim, "keep");
    await fs.symlink(victim, path.join(dir, "cpu-1.cpuprofile"));
    await expect(writeDump(dir, "cpu-1.cpuprofile", "{}")).rejects.toThrow("EEXIST");
    expect(await fs.readFile(victim, "utf8")).toBe("keep");
  });
});
