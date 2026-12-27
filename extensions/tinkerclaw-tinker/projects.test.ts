import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import plugin, { pageSettings } from "./index.js";
import { type ProjectsConfig, readInstructions, writeInstructions } from "./projects.js";

// 2026-12-04: /tinker/api/projects. The page names a project and a part; which file that is comes from the setting alone.

const TOKEN = "house-token";
const SHEET = `# Garden book

A book about gardens.

## Fixed instructions

Write in plain words.

### Tone

Friendly.

## State

Chapter 2.
`;
const TEXT = "Write in plain words.\n\n### Tone\n\nFriendly.";

let top: string;
let workspace: string;
let server: http.Server | undefined;
let base = "";
let warnings: string[];
const at = (...rel: string[]) => path.join(workspace, ...rel);
const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), text);
};
const read = (rel: string) => fs.readFileSync(at(rel), "utf8");
const copies = () => {
  try {
    return fs.readdirSync(at(".openclaw", "project-copies"));
  } catch {
    return [];
  }
};

beforeEach(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tinker-projects-")));
  workspace = path.join(top, "workspace");
  warnings = [];
  put("memory/projects/garden.md", SHEET);
});
afterEach(async () => {
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  server = undefined;
  fs.rmSync(top, { recursive: true, force: true });
});

async function start(projects?: ProjectsConfig) {
  type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>;
  let handler: Handler | undefined;
  const config = {
    gateway: { auth: { token: TOKEN }, controlUi: { dangerouslyDisableDeviceAuth: true } },
    agents: { list: [{ id: "other" }, { id: "house", default: true }] },
  };
  plugin.register({
    config,
    pluginConfig: projects && { projects },
    runtime: {
      config: { current: () => config },
      agent: {
        // The folder of the install's default agent, and of no other.
        resolveAgentWorkspaceDir: (_cfg: unknown, id: string) =>
          id === "house" ? workspace : path.join(top, "nowhere"),
      },
    },
    registerHttpRoute: (route: { handler: Handler }) => {
      handler = route.handler;
    },
    logger: { info: () => {}, warn: (m: string) => warnings.push(m), error: () => {} },
  } as never);
  server = http.createServer((req, res) => void handler!(req, res));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tinker/api/projects`;
}

const headers = { Authorization: `Bearer ${TOKEN}` };
async function get(name?: string) {
  const r = await fetch(name === undefined ? base : `${base}?name=${encodeURIComponent(name)}`, {
    headers,
  });
  return { status: r.status, body: await r.json() };
}
async function post(body: unknown) {
  const r = await fetch(base, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const names = async () =>
  ((await get()).body.projects as Array<{ name: string }>).map((p) => p.name);

describe("off and the door", () => {
  it("off: both addresses answer 404 and nothing is read or written", async () => {
    for (const setting of [undefined, {}, { enabled: false }]) {
      await start(setting);
      expect((await get()).status).toBe(404);
      expect((await get("Garden book")).status).toBe(404);
      const save = await post({ name: "Garden book", part: "sheet", text: "x", base: TEXT });
      expect(save.status).toBe(404);
      expect(read("memory/projects/garden.md")).toBe(SHEET);
      await new Promise((r) => server!.close(r));
    }
    server = undefined;
  });

  it("without the house token or the login cookie: 401, and a refused save changes nothing", async () => {
    await start({ enabled: true });
    const body = JSON.stringify({ name: "Garden book", part: "sheet", text: "x", base: TEXT });
    for (const init of [{}, { method: "POST", body }]) {
      const r = await fetch(base, init);
      expect({ status: r.status, body: await r.text() }).toEqual({
        status: 401,
        body: '{"error":"unauthorized"}',
      });
    }
    expect(read("memory/projects/garden.md")).toBe(SHEET);
    const r = await fetch(base, { headers: { Cookie: `tinker_gateway=${TOKEN}` } });
    expect(r.status).toBe(200);
    expect([...r.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
    expect((await fetch(base, { method: "DELETE", headers })).status).toBe(405);
  });
});

describe("the list", () => {
  it("one project a sheet, by its heading or its file name; README, _template and other files are none", async () => {
    put("memory/projects/README.md", "# How this works");
    put("memory/projects/_template.md", "# NAME");
    put("memory/projects/notes.txt", "# Notes");
    put("memory/projects/a-house.md", "```\n# not a heading\n```\nno title here");
    put("memory/projects/sub/inner.md", "# Inner");
    await start({ enabled: true });
    expect((await get()).body).toEqual({
      projects: [{ name: "a-house" }, { name: "Garden book" }],
    });
  });

  it("items come first in their order, give icons, and add a project with its own file; a shared name is one project", async () => {
    put("memory/projects/accounts.md", "# Accounts\n");
    put("imports/garden.md", "Be brief.\n");
    put("imports/course.md", "Teach.\n");
    await start({
      enabled: true,
      items: [
        { name: "Online course", icon: "course", instructionsFile: "imports/course.md" },
        { name: "garden BOOK", icon: "book", instructionsFile: "imports/garden.md" },
        { name: "Nobody's", icon: "star" },
      ],
    });
    expect((await get()).body).toEqual({
      projects: [
        { name: "Online course", icon: "course" },
        { name: "Garden book", icon: "book" },
        { name: "Accounts" },
      ],
    });
    expect((await get("Garden book")).body).toEqual({
      name: "Garden book",
      parts: [
        { part: "file", text: "Be brief." },
        { part: "sheet", text: TEXT },
      ],
    });
    expect((await get("Nobody's")).status).toBe(404);
  });

  it("two sheets with one title: the second goes by its file name", async () => {
    put("memory/projects/tea.md", "# Garden book\n");
    await start({ enabled: true });
    expect(await names()).toEqual(["Garden book", "tea"]);
  });

  it("another folder and another heading, as the setting says", async () => {
    put("notas/casa.md", "# Casa\r\n\r\n## Instrucciones fijas\r\n\r\nFrases cortas.\r\n");
    await start({ enabled: true, dir: "notas", instructionsHeading: "Instrucciones fijas" });
    expect((await get("Casa")).body.parts).toEqual([{ part: "sheet", text: "Frases cortas." }]);
  });

  it("no folder yet: an empty list", async () => {
    await start({ enabled: true, dir: "memory/none" });
    expect((await get()).body).toEqual({ projects: [] });
  });
});

describe("nothing outside the workspace", () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(top, "outside"));
    fs.writeFileSync(
      path.join(top, "outside", "secret.md"),
      "# Secret\n\n## Fixed instructions\nx",
    );
  });

  it("a path out of it, or a link that leaves it, is no project; it is told once", async () => {
    fs.symlinkSync(path.join(top, "outside", "secret.md"), at("memory/projects/link.md"));
    fs.symlinkSync(path.join(top, "outside"), at("linked"));
    await start({
      enabled: true,
      items: [
        { name: "Up", instructionsFile: "../outside/secret.md" },
        { name: "Absolute", instructionsFile: path.join(top, "outside", "secret.md") },
        { name: "Through a link", instructionsFile: "linked/secret.md" },
        { name: "A folder", instructionsFile: "memory" },
      ],
    });
    expect(await names()).toEqual(["Garden book"]);
    expect(warnings).toHaveLength(5);
    await names();
    expect(warnings).toHaveLength(5);
  });

  it("a folder of sheets outside it gives nothing", async () => {
    fs.symlinkSync(path.join(top, "outside"), at("linked"));
    for (const dir of ["../outside", "linked", path.join(top, "outside")]) {
      await start({ enabled: true, dir });
      expect(await names()).toEqual([]);
      await new Promise((r) => server!.close(r));
    }
    server = undefined;
  });

  it("a name or a part that is a path finds nothing", async () => {
    await start({ enabled: true });
    for (const name of ["../outside/secret.md", "memory/projects/garden.md", "", "__proto__"]) {
      expect((await get(name)).status).toBe(404);
      expect((await post({ name, part: "sheet", text: "x", base: "" })).status).toBe(404);
    }
    for (const part of ["file", "../outside/secret.md", 0, undefined]) {
      expect((await post({ name: "Garden book", part, text: "x", base: "" })).status).toBe(404);
    }
    expect(fs.readFileSync(path.join(top, "outside", "secret.md"), "utf8")).toContain("# Secret");
  });

  it("a link inside the workspace works, and a save goes through it and leaves the link", async () => {
    put("shared/tea.md", "# Tea\n\n## Fixed instructions\n\nGreen.\n");
    fs.symlinkSync(at("shared/tea.md"), at("memory/projects/tea.md"));
    await start({ enabled: true });
    const r = await post({ name: "Tea", part: "sheet", text: "Black.", base: "Green." });
    expect(r.status).toBe(200);
    expect(fs.lstatSync(at("memory/projects/tea.md")).isSymbolicLink()).toBe(true);
    expect(read("shared/tea.md")).toBe("# Tea\n\n## Fixed instructions\n\nBlack.\n");
  });

  it("the folder of the copies is a link: nothing is written, inside or outside", async () => {
    fs.symlinkSync(path.join(top, "outside"), at(".openclaw"));
    await start({ enabled: true });
    const r = await post({ name: "Garden book", part: "sheet", text: "New.", base: TEXT });
    expect(r.status).toBe(500);
    expect(read("memory/projects/garden.md")).toBe(SHEET);
    expect(fs.readdirSync(path.join(top, "outside"))).toEqual(["secret.md"]);
  });
});

describe("saving", () => {
  it("changes the section alone, keeps a dated copy of the old file and its mode, and leaves no temporary file", async () => {
    fs.chmodSync(at("memory/projects/garden.md"), 0o640);
    await start({ enabled: true });
    const r = await post({ name: "Garden book", part: "sheet", text: " Short.\r\n", base: TEXT });
    expect(r).toEqual({ status: 200, body: { ok: true, text: "Short." } });
    expect(read("memory/projects/garden.md")).toBe(
      "# Garden book\n\nA book about gardens.\n\n## Fixed instructions\n\nShort.\n\n## State\n\nChapter 2.\n",
    );
    expect(fs.statSync(at("memory/projects/garden.md")).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(at("memory/projects"))).toEqual(["garden.md"]);
    expect(copies()).toHaveLength(1);
    expect(copies()[0]).toMatch(/^\d{4}-\d\d-\d\dT[\d-]+Z--garden\.md$/);
    expect(read(`.openclaw/project-copies/${copies()[0]}`)).toBe(SHEET);
    expect((await get("Garden book")).body.parts).toEqual([{ part: "sheet", text: "Short." }]);
  });

  it("a file of its own is replaced whole", async () => {
    put("imports/garden.md", "Be brief.\n");
    await start({
      enabled: true,
      items: [{ name: "Garden book", instructionsFile: "imports/garden.md" }],
    });
    const text = "# Role\n\nYou are the editor.";
    const r = await post({ name: "Garden book", part: "file", text, base: "Be brief." });
    expect(r.status).toBe(200);
    expect(read("imports/garden.md")).toBe(`${text}\n`);
    expect(read("memory/projects/garden.md")).toBe(SHEET);
  });

  it("the text changed meanwhile: a conflict, nothing written, no copy", async () => {
    await start({ enabled: true });
    const changed = SHEET.replace("Friendly.", "Formal.");
    put("memory/projects/garden.md", changed);
    const r = await post({ name: "Garden book", part: "sheet", text: "Mine.", base: TEXT });
    expect(r).toEqual({ status: 409, body: { error: "conflict" } });
    expect(read("memory/projects/garden.md")).toBe(changed);
    expect(copies()).toEqual([]);
  });

  it("another section changed meanwhile: no conflict, and that change stays", async () => {
    await start({ enabled: true });
    put("memory/projects/garden.md", SHEET.replace("Chapter 2.", "Chapter 3."));
    expect(
      (await post({ name: "Garden book", part: "sheet", text: "Mine.", base: TEXT })).status,
    ).toBe(200);
    expect(read("memory/projects/garden.md")).toContain("## State\n\nChapter 3.\n");
  });

  it("the same text again writes nothing", async () => {
    await start({ enabled: true });
    expect(
      (await post({ name: "Garden book", part: "sheet", text: TEXT, base: TEXT })).status,
    ).toBe(200);
    expect(read("memory/projects/garden.md")).toBe(SHEET);
    expect(copies()).toEqual([]);
  });

  it("a text that would not come back whole is refused, and so is one that is too large", async () => {
    await start({ enabled: true });
    for (const text of ["One.\n\n## Two\n\nThree.", "```\nnever closed"]) {
      const r = await post({ name: "Garden book", part: "sheet", text, base: TEXT });
      expect(r).toEqual({ status: 422, body: { error: "heading" } });
    }
    const long = { name: "Garden book", part: "sheet", base: TEXT };
    expect((await post({ ...long, text: "x".repeat(257 * 1024) })).status).toBe(413);
    expect((await post({ ...long, text: "x".repeat(1100 * 1024) })).status).toBe(413);
    expect(read("memory/projects/garden.md")).toBe(SHEET);
    expect(copies()).toEqual([]);
  });

  it("a body that is not what the page sends", async () => {
    await start({ enabled: true });
    expect((await fetch(base, { method: "POST", headers, body: "{" })).status).toBe(400);
    for (const body of [null, [], {}, { name: "Garden book", part: "sheet", text: 1, base: "" }]) {
      expect((await post(body)).status).toBe(400);
    }
  });
});

describe("the section of a sheet", () => {
  const H = "Fixed instructions";
  const write = (raw: string, text: string) => writeInstructions(raw, "sheet", H, text);

  it("a sheet without it gets it under what its title says, and the rest keeps its place", () => {
    expect(write("# Tea\n\nAbout tea.\n\n## State\n\nOpen.\n", "Green.")).toBe(
      "# Tea\n\nAbout tea.\n\n## Fixed instructions\n\nGreen.\n\n## State\n\nOpen.\n",
    );
    expect(write("# Tea", "Green.")).toBe("# Tea\n\n## Fixed instructions\n\nGreen.\n");
    expect(write("", "Green.")).toBe("\n## Fixed instructions\n\nGreen.\n");
  });

  it("a # inside a code block neither starts nor ends it", () => {
    const raw = `# Tea\n\n~~~\n## ${H}\n~~~\n\n## ${H}\n\n\`\`\`sh\n# a comment\n\`\`\`\nEnd.\n\n# Next\n`;
    const text = "```sh\n# a comment\n```\nEnd.";
    expect(readInstructions(raw, "sheet", H)).toBe(text);
    expect(write(raw, `${text}\nMore.`)).toBe(raw.replace("End.", "End.\nMore."));
  });

  it("keeps the line ends of the file", () => {
    const raw = `# Tea\r\n\r\n## ${H}\r\n\r\nGreen.\r\n\r\n## State\r\n`;
    expect(write(raw, "Black.\nHot.")).toBe(raw.replace("Green.", "Black.\r\nHot."));
  });
});

describe("the page is told", () => {
  it("what it needs to know, and not which files they are", () => {
    const projects = {
      enabled: true,
      dir: "notes",
      openPhrase: "About {name}: ",
      items: [{ name: "Tea", instructionsFile: "tea.md" }],
      longChatMessages: 10,
    };
    expect(pageSettings({ projects }, {})).toEqual({
      projects: { openPhrase: "About {name}: ", longChatMessages: 10 },
    });
    expect(JSON.stringify(pageSettings({ projects: { enabled: true } }, {}))).toBe(
      '{"projects":{}}',
    );
    for (const off of [undefined, {}, { ...projects, enabled: false }]) {
      expect(pageSettings({ projects: off }, {})).toEqual({});
    }
  });
});

// 2026-12-22, from Zen's page (Mia), INVENTORY rows 15-17 (look part projectEdit): "＋ New project", "Convert to project"
// and "Rename" ask the server; it writes only inside the folder of the sheets, never over a file, never a second name.
describe("making and renaming a project", () => {
  it("off: create and rename answer 404 and write nothing", async () => {
    await start({ enabled: false });
    expect((await post({ action: "create", name: "Tea" })).status).toBe(404);
    expect((await post({ action: "rename", name: "Garden book", to: "Yard" })).status).toBe(404);
    expect(fs.readdirSync(at("memory/projects"))).toEqual(["garden.md"]);
    expect(read("memory/projects/garden.md")).toBe(SHEET);
  });

  it("create writes a new sheet with the name as its title and an empty instructions section; the list has it", async () => {
    await start({ enabled: true });
    const r = await post({ action: "create", name: "  Té   verde  " });
    expect(r).toEqual({ status: 201, body: { ok: true, name: "Té verde" } });
    expect(read("memory/projects/te-verde.md")).toBe("# Té verde\n\n## Fixed instructions\n\n");
    expect(await names()).toEqual(["Garden book", "Té verde"]);
    expect((await get("Té verde")).body).toEqual({
      name: "Té verde",
      parts: [{ part: "sheet", text: "" }],
    });
  });

  it("create makes the folder when there is none, and uses the setting's folder and heading", async () => {
    await start({ enabled: true, dir: "notes/projects", instructionsHeading: "Rules" });
    expect((await post({ action: "create", name: "Tea" })).status).toBe(201);
    expect(read("notes/projects/tea.md")).toBe("# Tea\n\n## Rules\n\n");
  });

  it("a name that is a project already is refused, in any case or spacing, and nothing is written", async () => {
    await start({ enabled: true, items: [{ name: "Herbs", instructionsFile: "herbs.md" }] });
    put("herbs.md", "Dry them.");
    for (const name of ["Garden book", "garden BOOK", " Garden  book ", "herbs"]) {
      expect(await post({ action: "create", name })).toEqual({
        status: 409,
        body: { error: "exists" },
      });
    }
    expect(fs.readdirSync(at("memory/projects"))).toEqual(["garden.md"]);
  });

  it("never writes over a file: a taken file name gets a number", async () => {
    put("memory/projects/garden.md", "# Garden book\n");
    put("memory/projects/_garden.md", "template");
    await start({ enabled: true });
    expect((await post({ action: "create", name: "Garden" })).status).toBe(201);
    expect(read("memory/projects/garden.md")).toBe("# Garden book\n");
    expect(read("memory/projects/garden-2.md")).toBe("# Garden\n\n## Fixed instructions\n\n");
  });

  it("a name that is no name, or would read back as another, is refused", async () => {
    await start({ enabled: true });
    for (const name of ["", "   ", "a\u0000b", "x".repeat(81), 7, undefined, null]) {
      expect((await post({ action: "create", name })).status).toBe(400);
    }
    expect((await post({ action: "create", name: "Notes #" })).status).toBe(422);
    expect((await post({ action: "delete", name: "Garden book" })).status).toBe(400);
    expect(fs.readdirSync(at("memory/projects"))).toEqual(["garden.md"]);
  });

  it("a path in the name stays a name: the file lands in the folder of the sheets", async () => {
    await start({ enabled: true });
    expect((await post({ action: "create", name: "../../outside/x" })).status).toBe(201);
    expect(fs.readdirSync(at("memory/projects")).toSorted()).toEqual(["garden.md", "outside-x.md"]);
    expect(fs.existsSync(path.join(top, "outside"))).toBe(false);
    expect((await post({ action: "create", name: "中文" })).status).toBe(201);
    expect(read("memory/projects/project.md")).toBe("# 中文\n\n## Fixed instructions\n\n");
  });

  it("a folder of sheets outside the workspace, or a link out of it, is refused and nothing is written there", async () => {
    fs.mkdirSync(path.join(top, "outside"));
    fs.symlinkSync(path.join(top, "outside"), at("linked"));
    // "linked/projects" does not exist yet: making it would follow the link out, so it is refused before mkdir.
    for (const dir of ["../outside", "linked", "linked/projects", path.join(top, "outside")]) {
      await start({ enabled: true, dir });
      expect((await post({ action: "create", name: "Tea" })).status).toBe(403);
      await new Promise((r) => server!.close(r));
    }
    server = undefined;
    expect(fs.readdirSync(path.join(top, "outside"))).toEqual([]);
  });

  it("a project named README gets a file the list reads, and shows", async () => {
    await start({ enabled: true });
    expect(await post({ action: "create", name: "README" })).toEqual({
      status: 201,
      body: { ok: true, name: "README" },
    });
    expect(fs.readdirSync(at("memory/projects")).toSorted()).toEqual(["garden.md", "readme-2.md"]);
    expect(await names()).toEqual(["Garden book", "README"]);
    expect((await post({ action: "create", name: "readme" })).status).toBe(409);
  });

  it("rename of a project the install config names is refused: it would split in two", async () => {
    put("herbs.md", "Dry them.");
    put("memory/projects/herbs.md", "# Herbs\n");
    await start({
      enabled: true,
      items: [
        { name: "Herbs", icon: "leaf", instructionsFile: "herbs.md" },
        { name: "garden BOOK", icon: "tree" },
      ],
    });
    for (const name of ["Herbs", "Garden book"]) {
      expect(await post({ action: "rename", name, to: "Dried herbs" })).toEqual({
        status: 422,
        body: { error: "configured" },
      });
    }
    expect(read("memory/projects/herbs.md")).toBe("# Herbs\n");
    expect(read("memory/projects/garden.md")).toBe(SHEET);
    expect(copies()).toEqual([]);
    expect(await names()).toEqual(["Herbs", "Garden book"]);
  });

  it("rename changes the sheet's title alone, keeps a copy, and the list has the new name", async () => {
    await start({ enabled: true });
    const r = await post({ action: "rename", name: "garden book", to: "Yard book" });
    expect(r).toEqual({ status: 200, body: { ok: true, name: "Yard book" } });
    expect(read("memory/projects/garden.md")).toBe(SHEET.replace("# Garden book", "# Yard book"));
    expect(fs.readdirSync(at("memory/projects"))).toEqual(["garden.md"]);
    expect(copies()).toHaveLength(1);
    expect(await names()).toEqual(["Yard book"]);
    expect((await get("Yard book")).body.parts).toEqual([{ part: "sheet", text: TEXT }]);
  });

  it("rename of a sheet with no title puts one on top, and keeps its line ends", async () => {
    put("memory/projects/tea.md", "## Fixed instructions\r\n\r\nGreen.\r\n");
    await start({ enabled: true });
    expect((await post({ action: "rename", name: "tea", to: "Green tea" })).status).toBe(200);
    expect(read("memory/projects/tea.md")).toBe(
      "# Green tea\r\n\r\n## Fixed instructions\r\n\r\nGreen.\r\n",
    );
  });

  it("rename to a name another project has, to no name, or of an unknown project, writes nothing", async () => {
    put("memory/projects/tea.md", "# Tea\n");
    await start({ enabled: true });
    expect((await post({ action: "rename", name: "Garden book", to: "TEA" })).status).toBe(409);
    expect((await post({ action: "rename", name: "Garden book", to: " " })).status).toBe(400);
    expect((await post({ action: "rename", name: "Garden book", to: "Notes #" })).status).toBe(422);
    expect((await post({ action: "rename", name: "Nope", to: "Yard" })).status).toBe(404);
    expect((await post({ action: "rename", to: "Yard" })).status).toBe(400);
    expect(read("memory/projects/garden.md")).toBe(SHEET);
    expect(copies()).toEqual([]);
  });

  it("rename of a project with no sheet (its own file only) is refused", async () => {
    put("herbs.md", "Dry them.");
    await start({ enabled: true, items: [{ name: "Herbs", instructionsFile: "herbs.md" }] });
    expect((await post({ action: "rename", name: "Herbs", to: "Dried herbs" })).status).toBe(422);
    expect(read("herbs.md")).toBe("Dry them.");
  });

  it("the same name in another case is allowed, and the same name again writes nothing", async () => {
    await start({ enabled: true });
    expect((await post({ action: "rename", name: "Garden book", to: "Garden book" })).status).toBe(
      200,
    );
    expect(copies()).toEqual([]);
    expect((await post({ action: "rename", name: "Garden book", to: "Garden Book" })).status).toBe(
      200,
    );
    expect(await names()).toEqual(["Garden Book"]);
  });
});
