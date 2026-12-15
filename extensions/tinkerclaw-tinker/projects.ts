// FORK 2026-12-04: the projects of the chat page (plugin config `projects`): /tinker/api/projects lists them, reads the fixed
// instructions of one and saves them. One sheet (*.md) in a folder of the agent's workspace is one project; `items` gives a
// project its icon, or adds one whose instructions are a file of their own.
//
// The page knows a project by its name and a text by "sheet" or "file". It never sends a path: every file comes from the
// setting or from the folder it names, with its symlinks resolved, and lies inside the workspace.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

export type ProjectsConfig = {
  enabled?: boolean;
  dir?: string;
  instructionsHeading?: string;
  openPhrase?: string;
  items?: Array<{ name: string; icon?: string; instructionsFile?: string }>;
  longChatMessages?: number;
  /** The "My files" row: only handed to the page (index.ts pageSettings), read in tinker-ui/src/projects-files.ts. */
  files?: { label?: string; url: string; icon?: string };
};

type PartId = "sheet" | "file";
type Project = { name: string; icon?: string; parts: Array<{ part: PartId; file: string }> };

const DEFAULT_DIR = "memory/projects";
const DEFAULT_HEADING = "Fixed instructions";
/** Where the old file goes before each save. Not under `memory`: a search there must not find old instructions. */
const COPIES_DIR = [".openclaw", "project-copies"];
const MAX_FILE_BYTES = 256 * 1024;
/** The new text and the text the page started from, with room for their escapes. */
const MAX_BODY_BYTES = 4 * MAX_FILE_BYTES;

const sameName = (name: string) => name.trim().normalize("NFC").toLowerCase();
const linesOf = (raw: string) => raw.split(/\r\n?|\n/);

/** The headings of a markdown text. A "#" inside a code block is none. */
function headingsOf(lines: string[]): Array<{ at: number; level: number; text: string }> {
  const out: Array<{ at: number; level: number; text: string }> = [];
  let fence = "";
  for (const [at, line] of lines.entries()) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (mark && !fence) {
      fence = mark[1];
    } else if (mark && mark[1].startsWith(fence) && !mark[2].trim()) {
      fence = "";
    } else if (!fence) {
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) {
        out.push({ at, level: heading[1].length, text: heading[2] });
      }
    }
  }
  return out;
}

const titleOf = (raw: string) => headingsOf(linesOf(raw)).find((h) => h.level === 1)?.text;

/** The lines under a sheet's instructions heading, up to the next heading that is not below it. */
function sectionOf(lines: string[], heading: string): { from: number; to: number } | null {
  const all = headingsOf(lines);
  const start = all.findIndex((h) => h.level > 1 && sameName(h.text) === sameName(heading));
  if (start < 0) {
    return null;
  }
  const next = all.slice(start + 1).find((h) => h.level <= all[start].level);
  return { from: all[start].at + 1, to: next?.at ?? lines.length };
}

/** The instructions a file holds: all of it, or one section of a sheet. */
export function readInstructions(raw: string, part: PartId, heading: string): string {
  const lines = linesOf(raw);
  if (part === "file") {
    return lines.join("\n").trim();
  }
  const section = sectionOf(lines, heading);
  return section ? lines.slice(section.from, section.to).join("\n").trim() : "";
}

/**
 * The file with new instructions in their place; the rest of a sheet stays as it is. Null when the new text would not come
 * back whole: a heading as high as the section's own would end it, an unclosed code block would swallow what follows.
 */
export function writeInstructions(
  raw: string,
  part: PartId,
  heading: string,
  text: string,
): string | null {
  const body = linesOf(text.trim());
  let lines = linesOf(raw);
  if (part === "file") {
    lines = [...body, ""];
  } else {
    const section = sectionOf(lines, heading);
    if (section) {
      lines.splice(section.from, section.to - section.from, "", ...body, "");
    } else {
      // A sheet without the section gets it after what stands under its title.
      const all = headingsOf(lines);
      const title = all.findIndex((h) => h.level === 1);
      const at = all.slice(title + 1).find((h) => h.level <= 2)?.at ?? lines.length;
      lines.splice(at, 0, ...(lines[at - 1]?.trim() ? [""] : []), `## ${heading}`, "", ...body, "");
    }
  }
  const next = lines.join(raw.includes("\r\n") ? "\r\n" : "\n");
  return readInstructions(next, part, heading) === body.join("\n") ? next : null;
}

/** `rel` with its symlinks resolved, or null when it does not exist or is not inside `root` (a real path itself). */
function insideRoot(root: string, rel: string): string | null {
  try {
    const real = fs.realpathSync(path.resolve(root, rel));
    return real === root || real.startsWith(root + path.sep) ? real : null;
  } catch {
    return null;
  }
}

function readableFile(root: string, rel: string): string | null {
  const real = insideRoot(root, rel);
  try {
    const stat = real ? fs.statSync(real) : null;
    if (!real || !stat?.isFile() || stat.size > MAX_FILE_BYTES) {
      return null;
    }
    fs.accessSync(real, fs.constants.R_OK);
    return real;
  } catch {
    return null;
  }
}

/** Every project of the install: those of `items` in their order, then the other sheets by name. */
export function listProjects(
  config: ProjectsConfig,
  root: string,
  warn: (message: string) => void = () => {},
): Project[] {
  const sheets = new Map<string, Project>();
  const dir = insideRoot(root, config.dir ?? DEFAULT_DIR);
  const entries = dir && fs.statSync(dir).isDirectory() ? fs.readdirSync(dir).toSorted() : [];
  for (const entry of entries) {
    if (!/^[^_.].*\.md$/i.test(entry) || /^readme\.md$/i.test(entry)) {
      continue;
    }
    const file = readableFile(root, path.join(dir!, entry));
    if (!file) {
      warn(`projects: the sheet ${entry} is too large or not a readable file inside the workspace`);
      continue;
    }
    const stem = entry.slice(0, -3);
    const title = titleOf(fs.readFileSync(file, "utf8")) ?? stem;
    // Two sheets with one title (a copied template): the second goes by its file name.
    const name = sheets.has(sameName(title)) ? stem : title;
    if (!sheets.has(sameName(name))) {
      sheets.set(sameName(name), { name, parts: [{ part: "sheet", file }] });
    }
  }
  const out = new Map<string, Project>();
  for (const item of config.items ?? []) {
    const id = sameName(item.name);
    const project = sheets.get(id) ?? { name: item.name.trim(), parts: [] };
    const file = item.instructionsFile ? readableFile(root, item.instructionsFile) : null;
    if (item.instructionsFile && !file) {
      warn(
        `projects: ${item.instructionsFile} is missing, too large or not a readable file inside the workspace`,
      );
    }
    if (out.has(id) || (!file && project.parts.length === 0)) {
      continue;
    }
    if (file) {
      project.parts.unshift({ part: "file", file });
    }
    out.set(id, { ...project, icon: item.icon });
    sheets.delete(id);
  }
  const rest = [...sheets.entries()].toSorted(([, a], [, b]) => a.name.localeCompare(b.name));
  return [...out.values(), ...rest.map(([, project]) => project)];
}

/** Keeps the file as it is under a dated name. A link on the way there is refused: the copy stays in the workspace. */
function keepCopy(root: string, file: string): void {
  let dir = root;
  for (const name of COPIES_DIR) {
    dir = path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.realpathSync(dir) !== dir) {
      throw new Error(`${name} is a link`);
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const copy = path.join(dir, `${stamp}--${path.basename(file)}`);
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
}

function replaceFile(file: string, content: string): void {
  const tmp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: "wx" });
    fs.chmodSync(tmp, fs.statSync(file).mode & 0o777);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

type Answer = [status: number, body: Record<string, unknown>];

function save(config: ProjectsConfig, root: string, projects: Project[], body: unknown): Answer {
  const { name, part, text, base } = (body ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || typeof text !== "string" || typeof base !== "string") {
    return [400, { error: "name, part, text and base required" }];
  }
  const project = projects.find((p) => sameName(p.name) === sameName(name));
  const target = project?.parts.find((p) => p.part === part);
  if (!target) {
    return [404, { error: "unknown project or part" }];
  }
  const heading = config.instructionsHeading?.trim() || DEFAULT_HEADING;
  const raw = fs.readFileSync(target.file, "utf8");
  const now = readInstructions(raw, target.part, heading);
  if (now !== readInstructions(base, "file", heading)) {
    return [409, { error: "conflict" }];
  }
  const next = writeInstructions(raw, target.part, heading, text);
  if (next === null) {
    return [422, { error: "heading" }];
  }
  if (Buffer.byteLength(next) > MAX_FILE_BYTES) {
    return [413, { error: "too large" }];
  }
  const saved = readInstructions(next, target.part, heading);
  if (saved !== now) {
    keepCopy(root, target.file);
    replaceFile(target.file, next);
  }
  return [200, { ok: true, text: saved }];
}

/**
 * GET lists the projects (`?name=` gives one with its texts), POST saves one text. The caller has checked who asks.
 */
export async function handleProjects(
  req: IncomingMessage,
  res: ServerResponse,
  page: {
    config: ProjectsConfig | undefined;
    workspaceDir: () => string;
    /** The name asked for, null for the list. */
    name: string | null;
    readBody: (req: IncomingMessage, max: number) => Promise<unknown>;
    warn: (message: string) => void;
  },
): Promise<void> {
  const answer = async (): Promise<Answer> => {
    const { config, name } = page;
    if (config?.enabled !== true) {
      return [404, { error: "projects are off" }];
    }
    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await page.readBody(req, MAX_BODY_BYTES);
      } catch (err) {
        return err instanceof SyntaxError
          ? [400, { error: "invalid JSON" }]
          : [413, { error: "too large" }];
      }
    } else if (req.method !== "GET") {
      return [405, { error: "method not allowed" }];
    }
    // From here on nothing waits: what is read is what is compared and replaced.
    const root = fs.realpathSync(page.workspaceDir());
    const projects = listProjects(config, root, page.warn);
    if (req.method === "POST") {
      return save(config, root, projects, body);
    }
    if (name === null) {
      return [200, { projects: projects.map((p) => ({ name: p.name, icon: p.icon })) }];
    }
    const project = projects.find((p) => sameName(p.name) === sameName(name));
    if (!project) {
      return [404, { error: "unknown project" }];
    }
    const heading = config.instructionsHeading?.trim() || DEFAULT_HEADING;
    const parts = project.parts.map(({ part, file }) => ({
      part,
      text: readInstructions(fs.readFileSync(file, "utf8"), part, heading),
    }));
    return [200, { name: project.name, parts }];
  };
  const [status, body] = await answer().catch((err: unknown): Answer => {
    page.warn(`projects: ${err instanceof Error ? err.message : String(err)}`);
    return [500, { error: "the project files could not be used" }];
  });
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}
