import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Regression (2026-12-02): with gateway.controlUi.dangerouslyDisableDeviceAuth the gateway does not
// ask for a token on /tinker, and six addresses under /tinker/api/ did not ask either. Recorded
// prompts and the mute switch also answered pages of any other site (Access-Control-Allow-Origin: *).

const TOKEN = "house-token";
const PROMPT = "a recorded prompt";
const PNG = Buffer.from("89504e470d0a1a0a", "hex");

let home: string;
let base: string;
let server: http.Server;
const at = (...rel: string[]) => path.join(home, ...rel);
const q = (p: string) => encodeURIComponent(p);

beforeAll(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tinker-gate-")));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  fs.mkdirSync(at(".openclaw", "data"), { recursive: true });
  fs.mkdirSync(at(".openclaw", "workspace", "kits", "demo"), { recursive: true });
  fs.mkdirSync(at("Pictures"), { recursive: true });
  fs.writeFileSync(at(".openclaw", "data", "jarvis-muted.json"), '{"muted":false}');
  fs.writeFileSync(at(".openclaw", "workspace", "kits", "demo", "kit.md"), "# Demo\n");
  fs.writeFileSync(at(".openclaw", "note.md"), "a private note");
  fs.writeFileSync(at("Pictures", "a.png"), PNG);

  const { default: plugin } = await import("./index.js");
  type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>;
  let handler: Handler | undefined;
  let auth: string | undefined;
  plugin.register({
    config: {
      gateway: { auth: { token: TOKEN }, controlUi: { dangerouslyDisableDeviceAuth: true } },
    },
    registerHttpRoute: (route: { handler: Handler; auth: string }) => {
      handler = route.handler;
      auth = route.auth;
    },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as never);
  // The case under test: the gateway itself asks for nothing, so the plugin has to.
  expect(auth).toBe("plugin");
  server = http.createServer((req, res) => void handler!(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

// The runner undoes every stub after each test, and the handler reads both per request.
beforeEach(() => {
  vi.stubEnv("HOME", home);
  const rows = () => [{ turn: 1, userMessage: PROMPT }];
  vi.stubGlobal("__anatomyDb", {
    queryRecentEvents: rows,
    queryEventsBefore: rows,
    querySessionEvents: rows,
    querySessionTree: rows,
  });
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  vi.resetModules();
  fs.rmSync(home, { recursive: true, force: true });
});

type Address = {
  name: string;
  path: () => string;
  post?: () => unknown;
  /** What the address answered before the gate, and still answers with a credential. */
  body: string;
};

const ADDRESSES: Address[] = [
  { name: "jarvis-mute", path: () => "jarvis-mute", body: '"muted":false' },
  {
    name: "jarvis-mute (write)",
    path: () => "jarvis-mute",
    post: () => ({ muted: false }),
    body: '"muted":false',
  },
  {
    name: "context-anatomy/recent",
    path: () => "context-anatomy/recent?hours=1",
    body: PROMPT,
  },
  { name: "context-anatomy/before", path: () => "context-anatomy/before?ts=9", body: PROMPT },
  {
    name: "context-anatomy of one chat",
    path: () => `context-anatomy/${q("agent:main:main")}?tree=1&limit=5`,
    body: PROMPT,
  },
  {
    name: "context-anatomy latest",
    path: () => `context-anatomy/${q("agent:main:main")}/latest`,
    body: PROMPT,
  },
  { name: "media", path: () => `media?path=${q(at("Pictures", "a.png"))}`, body: "PNG" },
  {
    name: "kit-content",
    path: () => `kit-content?path=${q(at(".openclaw", "workspace", "kits", "demo", "kit.md"))}`,
    body: "# Demo",
  },
  {
    name: "save-file",
    path: () => "save-file",
    post: () => ({
      path: at(".openclaw", "workspace", "kits", "demo", "saved.md"),
      content: "saved",
    }),
    body: '"ok":true',
  },
  {
    name: "the generic file reader",
    path: () => `file-read?path=${q(at(".openclaw", "note.md"))}`,
    body: "a private note",
  },
];

function ask(a: Address, headers: Record<string, string> = {}) {
  return fetch(`${base}/tinker/api/${a.path()}`, {
    // A page of another site can send this body type without a preflight.
    ...(a.post ? { method: "POST", body: JSON.stringify(a.post()) } : {}),
    headers: { Origin: "http://another.site", ...headers },
  });
}

describe("/tinker/api/* asks for the house token or the login cookie", () => {
  it.each(ADDRESSES)("$name answers 401 without one, and nothing else", async (a) => {
    for (const headers of [
      {},
      { Authorization: "Bearer not-the-token" },
      { Cookie: "tinker_gateway=not-the-token" },
      { Cookie: "tinker_seat=house-token" },
    ] as Record<string, string>[]) {
      const r = await ask(a, headers);
      expect({ status: r.status, body: await r.text() }).toEqual({
        status: 401,
        body: '{"error":"unauthorized"}',
      });
    }
  });

  it.each(ADDRESSES)("$name answers as before with the token or the cookie", async (a) => {
    for (const headers of [
      { Authorization: `Bearer ${TOKEN}` },
      { Cookie: `tinker_seat=me; tinker_gateway=${TOKEN}` },
    ] as Record<string, string>[]) {
      const r = await ask(a, headers);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain(a.body);
    }
  });

  it.each(ADDRESSES)("$name opens itself to no other site", async (a) => {
    const preflight = await fetch(`${base}/tinker/api/${a.path()}`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://another.site",
        "Access-Control-Request-Method": a.post ? "POST" : "GET",
        "Access-Control-Request-Headers": "authorization",
      },
    });
    for (const r of [preflight, await ask(a), await ask(a, { Authorization: `Bearer ${TOKEN}` })]) {
      expect([...r.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
    }
    expect(preflight.status).toBe(401);
  });

  it("a refused write changes nothing on disk", async () => {
    const target = at(".openclaw", "workspace", "kits", "demo", "refused.md");
    const mute = at(".openclaw", "data", "jarvis-muted.json");
    const before = fs.readFileSync(mute, "utf8");
    const write = (p: string, body: unknown) =>
      fetch(`${base}/tinker/api/${p}`, { method: "POST", body: JSON.stringify(body) });
    expect((await write("save-file", { path: target, content: "x" })).status).toBe(401);
    expect((await write("jarvis-mute", { muted: true })).status).toBe(401);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readFileSync(mute, "utf8")).toBe(before);
  });

  it("the addresses that already asked still ask, and so does one nobody wrote yet", async () => {
    for (const p of ["seat", "ui-state", "jarvis-voice/latest", "not-written-yet"]) {
      expect((await fetch(`${base}/tinker/api/${p}`)).status).toBe(401);
    }
    const headers = { Authorization: `Bearer ${TOKEN}` };
    for (const p of ["seat", "ui-state", "jarvis-voice/latest"]) {
      expect((await fetch(`${base}/tinker/api/${p}`, { headers })).status).toBe(200);
    }
  });

  it("the login page stays open, or nobody could get in", async () => {
    expect((await fetch(`${base}/tinker/login`)).status).toBe(200);
  });
});
