import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

// 2026-12-03: the install's page settings reach the page in window.__TINKER_CONFIG, beside the token, and only those that
// are switched on: an install that sets nothing gets the page it got before, to the byte.

const INDEX = path.join("tinker-ui", "dist", "index.html");
const PAGE = "<html><head><title>T</title></head><body></body></html>";

afterEach(() => {
  vi.restoreAllMocks();
});

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
async function servedPage(pluginConfig: unknown, ui?: unknown): Promise<string> {
  // A stand-in for the built page: this checkout may have none. The route first asks whether the build folder exists
  // (existsSync), so that answer is a stand-in too; without it a fresh clone gets "not built" (2026-12-04).
  const isIndex = (p: unknown) => typeof p === "string" && p.endsWith(INDEX);
  const isDist = (p: unknown) => typeof p === "string" && p.endsWith(path.dirname(INDEX));
  const { existsSync, statSync, readFileSync } = fs;
  vi.spyOn(fs, "existsSync").mockImplementation(((p: fs.PathLike) =>
    isDist(p) || isIndex(p) ? true : existsSync(p)) as never);
  vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, o?: never) =>
    isIndex(p) ? { mtimeMs: 1, isFile: () => true } : statSync(p, o)) as never);
  vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, o?: never) =>
    isIndex(p) ? PAGE : readFileSync(p, o)) as never);
  let handler: Handler | undefined;
  plugin.register({
    config: { gateway: { auth: { token: "t" } } },
    // The settings of `ui` are read live: a change there does not register the plugin again.
    ...(ui ? { runtime: { config: { current: () => ({ ui }) } } } : {}),
    pluginConfig,
    registerHttpRoute: (route: { handler: Handler }) => {
      handler = route.handler;
    },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as never);
  let body = "";
  await handler!(
    { url: "/tinker/", method: "GET", headers: { host: "h", authorization: "Bearer t" } },
    { statusCode: 0, setHeader: () => {}, end: (b: string) => (body = b) },
  );
  // The nonce of the config script is new at every load (page-csp.test.ts); the rest of the page is compared as it is.
  return body.replace(/ nonce="[^"]+"/, "");
}

describe("the page's settings", () => {
  it("an install that does not ask for the browser's voice gets the page as it was", async () => {
    const before =
      '<html><head><title>T</title><script>window.__TINKER_CONFIG={"token":"t"}</script>\n</head><body></body></html>';
    for (const config of [undefined, {}, { voice: {} }, { voice: { engine: "gateway" } }]) {
      expect(await servedPage(config)).toBe(before);
    }
  });

  it("with engine browser the page is told the voice, and the text cannot close its script", async () => {
    const voice = { engine: "browser", gender: "female", lang: "es-ES" };
    expect(await servedPage({ voice })).toContain(
      `<script>window.__TINKER_CONFIG=${JSON.stringify({ token: "t", voice })}</script>`,
    );
    const html = await servedPage({ voice: { ...voice, lang: "</script>" } });
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });

  it("the look: told to the page as it is set, and nothing when it is not", async () => {
    const look = { enabled: true, theme: "linen", welcome: { shortcuts: ["Garden"] } };
    expect(await servedPage({ look })).toContain(
      `<script>window.__TINKER_CONFIG=${JSON.stringify({ token: "t", look })}</script>`,
    );
    expect(await servedPage({ look: { enabled: false } })).toContain('"look":{"enabled":false}');
    expect(await servedPage({})).not.toContain('"look"');
  });

  it("the projects: the page is told that there are some and how to open a chat, not which files they are", async () => {
    const projects = {
      enabled: true,
      dir: "notes/projects",
      items: [{ name: "Garden", icon: "house", instructionsFile: "notes/garden.md" }],
      openPhrase: "Project {name}: ",
      longChatMessages: 30,
    };
    const told = { openPhrase: "Project {name}: ", longChatMessages: 30 };
    expect(await servedPage({ projects })).toContain(
      `<script>window.__TINKER_CONFIG=${JSON.stringify({ token: "t", projects: told })}</script>`,
    );
    for (const off of [{}, { ...projects, enabled: false }, { dir: "notes/projects" }]) {
      expect(await servedPage({ projects: off })).toBe(await servedPage({}));
    }
  });

  it("the projects' files row: told to the page when it is set, nothing extra when it is not", async () => {
    const files = { url: "https://example.org/files/index.html", label: "Deliverables" };
    expect(await servedPage({ projects: { enabled: true, files } })).toContain(
      `<script>window.__TINKER_CONFIG=${JSON.stringify({ token: "t", projects: { files } })}</script>`,
    );
    expect(await servedPage({ projects: { enabled: true } })).not.toContain('"files"');
    expect(await servedPage({ projects: { files } })).toBe(await servedPage({}));
  });

  it("titles in the language of the messages: told to the page only when asked for", async () => {
    expect(await servedPage({ titleLanguage: "messages" })).toContain(
      `<script>window.__TINKER_CONFIG=${JSON.stringify({ token: "t", titleLanguage: "messages" })}</script>`,
    );
    expect(await servedPage({ titleLanguage: "model" })).toBe(await servedPage({}));
  });

  it("the plain name of new chats is told to the page, and so is the empty one that brings the fortunes back", async () => {
    expect(await servedPage({}, { newChatName: " New chat " })).toContain(
      `<script>window.__TINKER_CONFIG=${JSON.stringify({ token: "t", newChatName: "New chat" })}</script>`,
    );
    expect(await servedPage({}, { newChatName: " " })).toContain(
      `<script>window.__TINKER_CONFIG=${JSON.stringify({ token: "t", newChatName: "" })}</script>`,
    );
  });

  it("the schema in the code is the manifest's, without its descriptions", () => {
    const bare = JSON.parse(
      JSON.stringify(manifest.configSchema, (k, v) => (k === "description" ? undefined : v)),
    );
    expect(plugin.configSchema).toEqual(bare);
  });
});
