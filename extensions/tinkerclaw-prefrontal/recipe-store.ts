import fs from "node:fs/promises";
import path from "node:path";

export interface RecipeFileEntry {
  path: string;
  content: string;
  writeMode?: "overwrite" | "append" | "skip-if-exists";
}

export interface RecipeKitFiles {
  owner: string;
  slug: string;
  files: RecipeFileEntry[];
}

export class RecipeStore {
  constructor(private opts: { rootDir: string }) {}

  resolveSandboxPath(owner: string, slug: string, relPath: string): string {
    if (path.isAbsolute(relPath))
      throw new Error(`recipe-store: absolute path rejected: ${relPath}`);
    const ownerSlug = `${this.safeSegment(owner)}/${this.safeSegment(slug)}`;
    const sandboxRoot = path.resolve(this.opts.rootDir, ownerSlug);
    const target = path.resolve(sandboxRoot, relPath);
    if (target !== sandboxRoot && !target.startsWith(sandboxRoot + path.sep)) {
      throw new Error(`recipe-store: path escapes sandbox: ${relPath} -> ${target}`);
    }
    return target;
  }

  /** `resolveSandboxPath` judges the text of a path. A link on disk would still carry the write outside. */
  private async rejectLinks(target: string): Promise<void> {
    // From the root down, so a recipe's own folder that is a link is refused too; the root itself may be reached by one.
    let at = path.resolve(this.opts.rootDir);
    for (const part of path.relative(at, target).split(path.sep)) {
      at = path.join(at, part);
      const stat = await fs.lstat(at).catch(() => null);
      if (stat?.isSymbolicLink()) {
        throw new Error(
          `recipe-store: will not write through the link ${at}: it is a symbolic link`,
        );
      }
    }
  }

  private safeSegment(s: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(s)) throw new Error(`recipe-store: unsafe segment: ${s}`);
    return s;
  }

  /**
   * FORK 2026-12-22: throws when a file would land outside the recipe's folder. An installation asks this for all its files
   * before it writes the first one, so a refusal leaves everything as it was.
   */
  async checkFiles(opts: { owner: string; slug: string; files: RecipeFileEntry[] }): Promise<void> {
    const sandboxRoot = this.resolveSandboxPath(opts.owner, opts.slug, ".");
    for (const entry of opts.files) {
      const target = this.resolveSandboxPath(opts.owner, opts.slug, entry.path);
      if (target === sandboxRoot) {
        throw new Error(`recipe-store: not a file path: ${JSON.stringify(entry.path)}`);
      }
      // A file that is written only when it is missing stays as it is, so a link in its place carries nothing out.
      const stays =
        entry.writeMode === "skip-if-exists" &&
        (await fs.access(target).then(
          () => true,
          () => false,
        ));
      if (!stays) {
        await this.rejectLinks(target);
      }
    }
  }

  /** What `relPath` will hold once the kit's files are written, or null when it will not exist. */
  async contentAfterWrite(kit: RecipeKitFiles, relPath: string): Promise<string | null> {
    const target = this.resolveSandboxPath(kit.owner, kit.slug, relPath);
    let text = await fs.readFile(target, "utf-8").catch(() => null);
    for (const entry of kit.files) {
      if (this.resolveSandboxPath(kit.owner, kit.slug, entry.path) !== target) {
        continue;
      }
      if (entry.writeMode === "append") {
        text = (text ?? "") + entry.content;
      } else if (entry.writeMode !== "skip-if-exists" || text === null) {
        text = entry.content;
      }
    }
    return text;
  }

  async writeKitFiles(opts: RecipeKitFiles): Promise<void> {
    await this.checkFiles(opts);
    for (const entry of opts.files) {
      const target = this.resolveSandboxPath(opts.owner, opts.slug, entry.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const mode = entry.writeMode ?? "overwrite";
      if (mode === "skip-if-exists") {
        try {
          await fs.access(target);
          continue;
        } catch {}
      }
      if (mode === "append") {
        await fs.appendFile(target, entry.content, "utf-8");
      } else {
        await fs.writeFile(target, entry.content, "utf-8");
      }
    }
  }

  async list(
    opts: { owner?: string } = {},
  ): Promise<Array<{ owner: string; slug: string; path: string }>> {
    const out: Array<{ owner: string; slug: string; path: string }> = [];
    let owners: string[];
    try {
      owners = await fs.readdir(this.opts.rootDir);
    } catch {
      return out;
    }
    for (const owner of owners) {
      if (opts.owner && owner !== opts.owner) continue;
      const ownerDir = path.join(this.opts.rootDir, owner);
      const stat = await fs.stat(ownerDir).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const slugs = await fs.readdir(ownerDir);
      for (const slug of slugs) {
        // DUAL-READ: recipe.md (canonical) then kit.md (legacy / Journey-installed).
        for (const fname of ["recipe.md", "kit.md"]) {
          const recipeMd = path.join(ownerDir, slug, fname);
          try {
            await fs.access(recipeMd);
            out.push({ owner, slug, path: recipeMd });
            break;
          } catch {}
        }
      }
    }
    return out;
  }

  rootDirPublic(): string {
    return this.opts.rootDir;
  }
}
