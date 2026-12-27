import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Regression (2026-12-19, Zen on a hosted install with no tinker-prod-ui): with the area tabs on, the tab strip filled
// for seconds with chats she had closed. Her desk file had no `tabs` key, tombstones a week old, and an area book any
// page could overwrite, because this plugin's /tinker/api/ui-state wrote each POST body as it came. It now applies the
// same write rules as tinker-prod-ui (scripts/lib/ui-state-merge.mjs). The desk is hers in shape: 20 areas, 37 open
// tabs, more than 50 tombstones.

const TOKEN = "house-token";
const T0 = 1_797_000_000_000;

let home: string;
let base: string;
let server: http.Server;
const deskFile = () => path.join(home, ".openclaw", "data", "tinker-ui-state.json");

function desk() {
  const areas = [{ id: "main", name: "Main", icon: "🏠" }];
  for (let i = 1; i < 20; i++) {
    areas.push({ id: `area-${i}`, name: `Area ${i}`, icon: "📁" });
  }
  const open: Array<Record<string, string>> = [
    { id: "tab-main", sessionKey: "agent:main:main", title: "🏠 Main" },
  ];
  const bookTabs: Record<string, string> = {};
  for (let i = 0; i < 36; i++) {
    open.push({ id: `tab-open-${i}`, sessionKey: `agent:main:tinker:o${i}`, title: `chat ${i}` });
    bookTabs[`tab-open-${i}`] = areas[1 + (i % 19)].id;
  }
  const closedTabs: Record<string, number> = {};
  for (let i = 0; i < 55; i++) {
    closedTabs[`tab-closed-${i}`] = T0 + i;
  }
  const book = { v: 1, at: T0 + 1000, on: true, areas, tabs: bookTabs, chats: {}, roots: {} };
  return { open, closedTabs, book };
}

async function post(body: unknown): Promise<number> {
  const r = await fetch(`${base}/tinker/api/ui-state`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  await r.text();
  return r.status;
}
const onDisk = () => JSON.parse(fs.readFileSync(deskFile(), "utf8"));

beforeAll(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tinker-ui-state-")));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  fs.mkdirSync(path.join(home, ".openclaw", "data"), { recursive: true });
  const { default: plugin } = await import("./index.js");
  type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>;
  let handler: Handler | undefined;
  plugin.register({
    config: {
      gateway: { auth: { token: TOKEN }, controlUi: { dangerouslyDisableDeviceAuth: true } },
    },
    registerHttpRoute: (route: { handler: Handler }) => {
      handler = route.handler;
    },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as never);
  server = http.createServer((req, res) => void handler!(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  vi.stubEnv("HOME", home);
  fs.rmSync(deskFile(), { force: true });
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(home, { recursive: true, force: true });
});

describe("the gateway plugin's desk file keeps the write rules", () => {
  it("a POST without tabs keeps the file's tab list instead of dropping the key", async () => {
    const d = desk();
    const choices = { "areas:book": JSON.stringify(d.book) };
    expect(
      await post({ collapsed: {}, flags: {}, choices, tabs: d.open, closedTabs: d.closedTabs }),
    ).toBe(200);
    expect(await post({ collapsed: {}, flags: {}, choices, closedTabs: d.closedTabs })).toBe(200);
    expect(onDisk().tabs.map((t: { id: string }) => t.id)).toEqual(d.open.map((t) => t.id));
  });

  it("a stale page neither drops tombstones nor writes a closed tab back", async () => {
    const d = desk();
    const choices = { "areas:book": JSON.stringify(d.book) };
    const closedNow = { ...d.closedTabs };
    for (let i = 0; i < 5; i++) {
      closedNow[`tab-open-${i}`] = T0 + 5000 + i;
    }
    // Another page closed five more tabs.
    expect(
      await post({ choices, tabs: [d.open[0], ...d.open.slice(6)], closedTabs: closedNow }),
    ).toBe(200);
    // This page still holds all 37 and only the 55 old tombstones.
    expect(await post({ choices, tabs: d.open, closedTabs: d.closedTabs })).toBe(200);
    const file = onDisk();
    expect(Object.keys(file.closedTabs)).toHaveLength(60);
    const ids = file.tabs.map((t: { id: string }) => t.id);
    expect(ids).toHaveLength(32);
    for (let i = 0; i < 5; i++) {
      expect(ids).not.toContain(`tab-open-${i}`);
    }
  });

  it("an older area book, or a page with none, never replaces the newer book", async () => {
    const d = desk();
    expect(await post({ choices: { "areas:book": JSON.stringify(d.book) }, tabs: d.open })).toBe(
      200,
    );
    const older = { ...d.book, at: d.book.at - 1, on: false };
    expect(await post({ choices: { "areas:book": JSON.stringify(older) } })).toBe(200);
    expect(JSON.parse(onDisk().choices["areas:book"])).toMatchObject({ at: d.book.at, on: true });
    expect(await post({ choices: {} })).toBe(200);
    expect(JSON.parse(onDisk().choices["areas:book"]).areas).toHaveLength(20);
  });

  it("refuses a body that is not a snapshot and leaves the file alone", async () => {
    const d = desk();
    expect(await post({ tabs: d.open })).toBe(200);
    const before = fs.readFileSync(deskFile(), "utf8");
    expect(await post({ tabs: {} })).toBe(400);
    expect(fs.readFileSync(deskFile(), "utf8")).toBe(before);
  });
});
