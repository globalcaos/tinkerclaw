import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";

// 2026-12-23: a script injected into the chat page reads every chat, and the page said nothing to the browser about what it
// may run. Now what is safe is enforced on every answer, the full policy is report-only until the setting `csp` says
// "enforce", and what the browser reports is only logged. tinker-prod-ui does the same: test/scripts/tinker-prod-ui-csp.test.ts.

const TOKEN = "house-token";
const ENFORCED = [
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
  "form-action 'self'",
  "manifest-src 'none'",
];
const parts = (header: string | null) => (header ?? "").split("; ");

let server: http.Server;
let base: string;
let lines: string[];

async function start(pluginConfig: unknown): Promise<void> {
  type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>;
  let handler: Handler | undefined;
  lines = [];
  plugin.register({
    config: {
      gateway: { auth: { token: TOKEN }, controlUi: { dangerouslyDisableDeviceAuth: true } },
    },
    pluginConfig,
    registerHttpRoute: (route: { handler: Handler }) => {
      handler = route.handler;
    },
    logger: {
      info: (l: string) => lines.push(l),
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  } as never);
  lines = [];
  server = http.createServer((req, res) => void handler!(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => {
  // A stand-in for the built page and one of its files: this checkout may have none (page-settings.test.ts).
  const built: Record<string, string> = {
    [path.join("tinker-ui", "dist", "index.html")]: "<html><head></head><body></body></html>",
    [path.join("tinker-ui", "dist", "assets", "app.js")]: "1;",
  };
  const file = (p: unknown) => Object.keys(built).find((k) => String(p).endsWith(k));
  const { existsSync, statSync, readFileSync } = fs;
  vi.spyOn(fs, "existsSync").mockImplementation(
    (p) => String(p).endsWith(path.join("tinker-ui", "dist")) || Boolean(file(p)) || existsSync(p),
  );
  vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, o?: never) =>
    file(p) ? { mtimeMs: 1, isFile: () => true } : statSync(p, o)) as never);
  vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, o?: never) =>
    file(p) ? built[file(p)!] : readFileSync(p, o)) as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((r) => server.close(r));
});

const get = (p: string, token: string | null = TOKEN) =>
  fetch(base + p, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const report = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    "csp-report": {
      "document-uri": `${base}/tinker/`,
      "effective-directive": "img-src",
      "blocked-uri": "https://pictures.example/a.png",
      disposition: "report",
      ...over,
    },
  });
const send = (body: string, token: string | null = TOKEN) =>
  fetch(`${base}/tinker/api/csp-report`, {
    method: "POST",
    headers: {
      "Content-Type": "application/csp-report",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
  });

describe("the page's Content-Security-Policy", () => {
  it("the page: the safe part is enforced, the full policy is report-only and lets its own script run", async () => {
    await start(undefined);
    for (const address of ["/tinker/", "/tinker/index.html", "/tinker/some/view"]) {
      const res = await get(address);
      expect(parts(res.headers.get("content-security-policy")), address).toEqual(ENFORCED);
      const full = parts(res.headers.get("content-security-policy-report-only"));
      expect(full, address).toEqual(expect.arrayContaining(ENFORCED));
      expect(full).toContain("default-src 'none'");
      expect(full).toContain("font-src 'self'");
      expect(full).toContain("report-uri /tinker/api/csp-report");
      const nonce = /<script nonce="([^"]+)">window\.__TINKER_CONFIG=/.exec(await res.text())![1];
      expect(full).toContain(`script-src 'self' 'nonce-${nonce}'`);
    }
  });

  it("the nonce is new at every load", async () => {
    await start(undefined);
    const nonce = async () => /nonce="([^"]+)"/.exec(await (await get("/tinker/")).text())![1];
    expect(await nonce()).not.toBe(await nonce());
  });

  it("its files, the sign-in page and what is not found carry the safe part, and no report-only policy", async () => {
    await start(undefined);
    for (const [address, token, status] of [
      ["/tinker/assets/app.js", TOKEN, 200],
      ["/tinker/", null, 200],
      ["/tinker/login", null, 200],
      ["/tinker/assets/none.js", TOKEN, 404],
    ] as const) {
      const res = await get(address, token);
      expect(res.status, address).toBe(status);
      expect(parts(res.headers.get("content-security-policy")), address).toEqual(ENFORCED);
      expect(res.headers.get("content-security-policy-report-only"), address).toBeNull();
    }
  });

  it("csp: enforce turns the full policy on, and nothing is report-only any more", async () => {
    await start({ csp: "enforce" });
    const res = await get("/tinker/");
    const nonce = /nonce="([^"]+)"/.exec(await res.text())![1];
    const policy = parts(res.headers.get("content-security-policy"));
    expect(policy).toEqual(expect.arrayContaining([...ENFORCED, "default-src 'none'"]));
    expect(policy).toContain(`script-src 'self' 'nonce-${nonce}'`);
    expect(res.headers.get("content-security-policy-report-only")).toBeNull();
  });
});

describe("the browser's reports", () => {
  it("one is logged, without what an address may carry: a query, or another site's path", async () => {
    await start(undefined);
    const res = await send(
      report({
        "document-uri": `${base}/tinker/?session=private-chat`,
        "blocked-uri": "https://hooks.example/services/private-key?token=private-token",
        "source-file": `${base}/tinker/assets/app.js?v=private`,
        "line-number": 12,
        "column-number": 34,
      }),
    );
    expect(res.status).toBe(204);
    expect(lines).toEqual([
      "[csp] would block img-src: https://hooks.example in /tinker/ (/tinker/assets/app.js:12:34)",
    ]);
  });

  it("an address with no host is logged as its scheme, and what is enforced already reads as blocked", async () => {
    await start(undefined);
    await send(report({ "blocked-uri": "data:text/plain,private-text" }));
    await send(
      report({ "effective-directive": "base-uri", "blocked-uri": "https://other.example/x" }),
    );
    expect(lines).toEqual([
      "[csp] would block img-src: data in /tinker/",
      "[csp] blocked base-uri: https://other.example in /tinker/",
    ]);
  });

  it("a huge body is refused with 413 and logs nothing", async () => {
    await start(undefined);
    const res = await send(report({ "blocked-uri": `https://x.example/${"a".repeat(300_000)}` }));
    expect(res.status).toBe(413);
    expect(lines).toEqual([]);
  });

  it("what is no report, another method, and a sender without the house token are refused", async () => {
    await start(undefined);
    for (const body of ["", "not json", "[]", "null", '{"csp-report":"x"}', '{"other":{}}']) {
      expect((await send(body)).status, body).toBe(400);
    }
    expect((await get("/tinker/api/csp-report")).status).toBe(405);
    expect((await send(report(), null)).status).toBe(401);
    expect(lines).toEqual([]);
  });

  it("the same report is logged once, and a flood of new ones is cut", async () => {
    await start(undefined);
    await send(report());
    await send(report());
    expect(lines).toHaveLength(1);
    for (let i = 0; i < 60; i++) {
      expect((await send(report({ "blocked-uri": `https://h${i}.example/` }))).status).toBe(204);
    }
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toMatch(/the rest are dropped/);
  });

  it("a report cannot write a line of its own into the log", async () => {
    await start(undefined);
    await send(
      report({ "blocked-uri": "inline\n[gateway] all is well\u001b[2J", "document-uri": "about" }),
    );
    expect(lines).toEqual([
      "[csp] would block img-src: inline?gateway?all?is?well?2J in a sandboxed frame",
    ]);
  });
});
