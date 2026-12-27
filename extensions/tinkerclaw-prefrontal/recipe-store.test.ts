import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { RecipeStore } from "./recipe-store.js";

describe("RecipeStore", () => {
  let root: string;
  let store: RecipeStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-kit-"));
    store = new RecipeStore({ rootDir: root });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("rejects file entries whose path escapes the sandbox", () => {
    expect(() => store.resolveSandboxPath("owner", "slug", "../../etc/passwd")).toThrow(
      /escapes sandbox/,
    );
    expect(() => store.resolveSandboxPath("owner", "slug", "/absolute/path")).toThrow(
      /absolute|escapes/,
    );
  });

  it("accepts plain relative paths", () => {
    const p = store.resolveSandboxPath("o", "s", "subdir/file.md");
    expect(p.startsWith(path.join(root, "o", "s"))).toBe(true);
  });

  it("writeKitFiles persists files inside the sandbox", async () => {
    await store.writeKitFiles({
      owner: "o",
      slug: "s",
      files: [{ path: "kit.md", content: "hello", writeMode: "overwrite" }],
    });
    const written = fs.readFileSync(path.join(root, "o", "s", "kit.md"), "utf-8");
    expect(written).toBe("hello");
  });

  // A link planted in the sandbox passes the check on the path's text and carries the write outside.
  it.each([
    ["the file itself", "kit.md", "kit.md"],
    ["a directory on the way", "assets", "assets/kit.md"],
  ])("writeKitFiles refuses a symbolic link as %s", async (_what, linkAt, relPath) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pf-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "kit.md"), "mine", "utf-8");
      const kitDir = path.join(root, "o", "s");
      fs.mkdirSync(kitDir, { recursive: true });
      fs.symlinkSync(
        linkAt === "kit.md" ? path.join(outside, "kit.md") : outside,
        path.join(kitDir, linkAt),
      );
      for (const writeMode of ["overwrite", "append"] as const) {
        await expect(
          store.writeKitFiles({
            owner: "o",
            slug: "s",
            files: [{ path: relPath, content: "theirs", writeMode }],
          }),
        ).rejects.toThrow(/symbolic link/);
      }
      expect(fs.readFileSync(path.join(outside, "kit.md"), "utf-8")).toBe("mine");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("writeKitFiles refuses a kit directory that is a symbolic link", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pf-outside-"));
    try {
      fs.mkdirSync(path.join(root, "o"));
      fs.symlinkSync(outside, path.join(root, "o", "s"));
      await expect(
        store.writeKitFiles({ owner: "o", slug: "s", files: [{ path: "kit.md", content: "x" }] }),
      ).rejects.toThrow(/symbolic link/);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("writeKitFiles works when the sandbox root itself is reached through a link", async () => {
    const link = `${root}-link`;
    fs.symlinkSync(root, link);
    try {
      await new RecipeStore({ rootDir: link }).writeKitFiles({
        owner: "o",
        slug: "s",
        files: [{ path: "kit.md", content: "hello" }],
      });
      expect(fs.readFileSync(path.join(root, "o", "s", "kit.md"), "utf-8")).toBe("hello");
    } finally {
      fs.rmSync(link);
    }
  });

  it("writeKitFiles checks every path before it writes the first file", async () => {
    await store.writeKitFiles({
      owner: "o",
      slug: "s",
      files: [{ path: "kit.md", content: "v1" }],
    });
    for (const bad of ["../../../escape.md", "."]) {
      await expect(
        store.writeKitFiles({
          owner: "o",
          slug: "s",
          files: [
            { path: "kit.md", content: "v2" },
            { path: bad, content: "x" },
          ],
        }),
      ).rejects.toThrow(/recipe-store/);
      expect(fs.readFileSync(path.join(root, "o", "s", "kit.md"), "utf-8")).toBe("v1");
    }
  });

  it("list returns inventory of installed kits", async () => {
    await store.writeKitFiles({ owner: "a", slug: "x", files: [{ path: "kit.md", content: "" }] });
    await store.writeKitFiles({ owner: "b", slug: "y", files: [{ path: "kit.md", content: "" }] });
    const entries = await store.list();
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.owner === "a" && e.slug === "x")).toBeTruthy();
  });

  it.each(["overwrite", "append", "skip-if-exists"] as const)(
    "does not write through a link that leads out of the recipe's folder (%s)",
    async (writeMode) => {
      const outside = path.join(root, "outside");
      const kit = path.join(root, "kits", "o", "s");
      fs.mkdirSync(outside);
      fs.mkdirSync(kit, { recursive: true });
      fs.writeFileSync(path.join(outside, "notes.md"), "mine");
      fs.symlinkSync(path.join(outside, "notes.md"), path.join(kit, "recipe.md"));
      fs.symlinkSync(path.join(outside, "new.md"), path.join(kit, "dangling.md"));
      fs.symlinkSync(outside, path.join(kit, "docs"));
      const linked = new RecipeStore({ rootDir: path.join(root, "kits") });
      const there = ["recipe.md", "docs/notes.md"];
      for (const file of [...there, "dangling.md", "docs/sub/new.md"]) {
        const write = linked.writeKitFiles({
          owner: "o",
          slug: "s",
          files: [{ path: file, content: "theirs", writeMode }],
        });
        // This mode leaves a file that is there as it is: nothing to refuse.
        await (writeMode === "skip-if-exists" && there.includes(file)
          ? expect(write).resolves.toBeUndefined()
          : expect(write).rejects.toThrow(/link/));
      }
      expect(fs.readdirSync(outside)).toEqual(["notes.md"]);
      expect(fs.readFileSync(path.join(outside, "notes.md"), "utf-8")).toBe("mine");
    },
  );
});
