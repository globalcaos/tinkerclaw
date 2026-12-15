import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GANTT_AREA_PREFIX,
  PENDING_PATHS,
  registerGatewayRoutes,
  TASKS_PATHS,
} from "./gateway-routes.js";
import { addItem, pendingDirFor } from "./lib/pending-decisions.mjs";
import { addCard, findCard, taskCardsDirFor } from "./lib/task-cards.mjs";

// 2026-12-11: a page served by the gateway asked /api/pending and /api/gantt/area/* and got 404 (only the owner's
// page server answered them), so its mega-chat showed no cards and no Gantt.

const TOKEN = "synthetic-house-token";
const TICKET = "agent:main:tinker:parts";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<unknown>;
type Route = { path: string; match?: string; auth: string; handler: Handler };

let home: string;
let base: string;
let server: http.Server;
let routes: Route[];

const deskStateFile = () => path.join(home, ".openclaw", "data", "tinker-ui-state.json");
const seatDesk = (seat: string) =>
  path.join(home, ".openclaw", "data", "seats", seat, "tinker-ui-state.json");
const card = (title: string) => ({
  area: "area-one",
  ticket: TICKET,
  title,
  why: "Two suppliers: one is cheaper, the other ships this week.",
  options: [
    { label: "Order now", text: "Order the parts from the faster supplier now." },
    { label: "Wait", text: "Wait a week for the cheaper supplier." },
  ],
  recommended: 0,
  before: null,
  by: TICKET,
});
const file = (desk: string, title: string) => {
  const r = addItem(pendingDirFor(desk), card(title), Date.now());
  expect(r.ok).toBe(true);
};
const bearer = { Authorization: `Bearer ${TOKEN}` };
const titles = async (res: Response) => {
  const body = (await res.json()) as { areas: Record<string, { title: string }[]> };
  return (body.areas["area-one"] ?? []).map((i) => i.title);
};

function register(config: unknown, pluginConfig?: unknown): Route[] {
  const got: Route[] = [];
  registerGatewayRoutes({
    config,
    pluginConfig,
    registerHttpRoute: (r: Route) => got.push(r),
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as never);
  return got;
}

beforeAll(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "megachat-gw-")));
  fs.mkdirSync(path.dirname(deskStateFile()), { recursive: true });
  fs.writeFileSync(deskStateFile(), JSON.stringify({ collapsed: {}, flags: {}, choices: {} }));
  routes = register({
    gateway: { auth: { token: TOKEN }, controlUi: { dangerouslyDisableDeviceAuth: true } },
  });
  // The gateway's own matching: an exact path first, then a prefix.
  server = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const route =
      routes.find((r) => r.match === "exact" && r.path === p) ??
      routes.find((r) => r.match === "prefix" && (p === r.path || p.startsWith(`${r.path}/`)));
    if (!route) {
      res.statusCode = 404;
      res.end();
      return;
    }
    void route.handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("TINKER_REQUIRE_SEAT", "");
  vi.stubEnv("TINKER_OWNER_AREA_HISTORY", "");
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(home, { recursive: true, force: true });
});

describe("registration", () => {
  it("claims the page's paths with the auth of tinkerclaw-tinker's /tinker route", () => {
    expect(routes.map((r) => [r.path, r.match, r.auth])).toEqual([
      ...PENDING_PATHS.map((p) => [p, "exact", "plugin"]),
      ...TASKS_PATHS.map((p) => [p, "exact", "plugin"]),
      [GANTT_AREA_PREFIX, "prefix", "plugin"],
    ]);
    // Without the loopback switch the gateway checks the Bearer before the handler runs.
    const strict = register({ gateway: { auth: { token: TOKEN } } });
    expect(new Set(strict.map((r) => r.auth))).toEqual(new Set(["gateway"]));
  });
});

describe("GET /api/pending", () => {
  it("answers the owner desk's cards to the house token, as Bearer or as the door cookie", async () => {
    file(deskStateFile(), "The parts list");
    const res = await fetch(`${base}/api/pending`, { headers: bearer });
    expect(res.status).toBe(200);
    expect(await titles(res)).toContain("The parts list");
    const byCookie = await fetch(`${base}/api/pending`, {
      headers: { cookie: `other=1; tinker_gateway=${encodeURIComponent(TOKEN)}` },
    });
    expect(byCookie.status).toBe(200);
    expect(await titles(byCookie)).toContain("The parts list");
  });

  it("refuses without the token, with a wrong one, and on every pending path", async () => {
    for (const p of PENDING_PATHS) {
      const refused: Record<string, string>[] = [
        {},
        { Authorization: "Bearer wrong" },
        { cookie: "tinker_gateway=x" },
      ];
      for (const headers of refused) {
        const res = await fetch(`${base}${p}`, { headers });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      }
    }
  });

  it("reads a seat's own desk, and refuses a seat-less read in a hive", async () => {
    file(seatDesk("team-1"), "Only on the team desk");
    const seat = await fetch(`${base}/api/pending`, {
      headers: { ...bearer, "X-Tinker-Seat": "team-1" },
    });
    expect(await titles(seat)).toEqual(["Only on the team desk"]);
    const owner = await fetch(`${base}/api/pending`, { headers: bearer });
    expect(await titles(owner)).not.toContain("Only on the team desk");
    vi.stubEnv("TINKER_REQUIRE_SEAT", "1");
    const hive = await fetch(`${base}/api/pending`, { headers: bearer });
    expect(hive.status).toBe(400);
  });

  it("shows a card filed after the page's last read at its next read (no push stream on the gateway)", async () => {
    const before = await titles(await fetch(`${base}/api/pending`, { headers: bearer }));
    expect(before).not.toContain("Filed meanwhile");
    file(deskStateFile(), "Filed meanwhile");
    const after = await titles(await fetch(`${base}/api/pending`, { headers: bearer }));
    expect(after).toContain("Filed meanwhile");
  });

  it("writes a Dismiss to the same store the tool and the page server use", async () => {
    file(deskStateFile(), "To dismiss");
    const body = (await (await fetch(`${base}/api/pending`, { headers: bearer })).json()) as {
      areas: Record<string, { id: string; title: string }[]>;
    };
    const item = body.areas["area-one"].find((i) => i.title === "To dismiss")!;
    const res = await fetch(`${base}/api/pending/dismiss`, {
      method: "POST",
      headers: { ...bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ area: "area-one", id: item.id, dismissed: true }),
    });
    expect(res.status).toBe(200);
    const stored = JSON.parse(
      fs.readFileSync(path.join(pendingDirFor(deskStateFile()), "area-one.json"), "utf8"),
    ) as { items: { id: string; state: string }[] };
    expect(stored.items.find((i) => i.id === item.id)?.state).toBe("dismissed");
  });
});

describe("GET /api/gantt/area/<area>", () => {
  const page = { ...bearer, "X-Tinker-Action": "gantt-area" };
  const snapshot = '{"contract":1,"lanes":[]}';
  beforeAll(() => {
    const dir = path.join(home, ".openclaw", "data", "megachat-gantt", "synthetic");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "all.json"), snapshot);
  });
  const get = (suffix: string, headers: Record<string, string>, method = "GET") =>
    fetch(`${base}/api/gantt/area/synthetic${suffix}`, { headers, method });

  it("stays closed without the owner opt-in", async () => {
    const res = await get("", page);
    expect(res.status).toBe(403);
  });

  it("streams the snapshot to the owner's page once opted in, and refuses the rest", async () => {
    vi.stubEnv("TINKER_OWNER_AREA_HISTORY", "1");
    const ok = await get("", page);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    expect(await ok.text()).toBe(snapshot);
    for (const [suffix, headers, status, method] of [
      ["", {}, 401, "GET"],
      ["", { "X-Tinker-Action": "gantt-area", Authorization: "Bearer wrong" }, 401, "GET"],
      ["", bearer, 403, "GET"],
      ["", { ...page, "X-Tinker-Seat": "team-1" }, 403, "GET"],
      ["", { ...page, "Sec-Fetch-Site": "cross-site" }, 403, "GET"],
      ["", page, 405, "POST"],
      ["/extra", page, 400, "GET"],
      ["?range=month", page, 400, "GET"],
      ["?range=week", page, 404, "GET"],
    ] as const) {
      const res = await get(suffix, headers, method);
      expect([suffix, res.status]).toEqual([suffix, status]);
      await res.body?.cancel();
    }
    vi.stubEnv("TINKER_REQUIRE_SEAT", "1");
    expect((await get("", page)).status).toBe(403);
  });

  it("opens by the plugin setting areaGantt too, with no environment variable", async () => {
    const own = register(
      { gateway: { auth: { token: TOKEN }, controlUi: { dangerouslyDisableDeviceAuth: true } } },
      { areaGantt: true },
    ).find((r) => r.match === "prefix")!;
    const srv = http.createServer((req, res) => void own.handler(req, res));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${at}/api/gantt/area/synthetic`, { headers: page });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(snapshot);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it("answers 404 for the bare prefix", async () => {
    const res = await fetch(`${base}/api/gantt/area`, { headers: bearer });
    expect(res.status).toBe(404);
  });
});

// FORK 2026-12-11 (tasks panel): the Tasks board on a gateway-served page; no store yet must not read as a 404.
describe("/api/tasks*", () => {
  const json = { ...bearer, "Content-Type": "application/json" };

  it("answers 200 and an empty board when the desk has no store", async () => {
    expect(fs.existsSync(taskCardsDirFor(deskStateFile()))).toBe(false);
    const res = await fetch(`${base}/api/tasks?area=area-one`, { headers: bearer });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { v: number; cards: unknown[] };
    expect(body.v).toBe(1);
    expect(body.cards).toEqual([]);
  });

  it("refuses every tasks path without the token or with a wrong one", async () => {
    for (const p of TASKS_PATHS) {
      for (const headers of [{}, { Authorization: "Bearer wrong" }] as Record<string, string>[]) {
        const res = await fetch(`${base}${p}`, { headers });
        expect([p, res.status]).toEqual([p, 401]);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      }
    }
  });

  it("serves the desk's board and writes his Dismiss to the same store", async () => {
    const dir = taskCardsDirFor(deskStateFile());
    const made = addCard(dir, "area-one", { title: "Synthetic slides", by: TICKET }, Date.now());
    expect(made.ok).toBe(true);
    const id = made.ok ? made.card.id : "";
    const feed = (await (
      await fetch(`${base}/api/tasks?area=all`, { headers: bearer })
    ).json()) as {
      cards: { id: string; title: string }[];
    };
    expect(feed.cards.map((c) => c.title)).toEqual(["Synthetic slides"]);
    const res = await fetch(`${base}/api/tasks/dismiss`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ id }),
    });
    expect(res.status).toBe(200);
    expect(typeof findCard(dir, id)?.card.dismissedAt).toBe("number");
    const seen = await fetch(`${base}/api/tasks/seen`, {
      method: "POST",
      headers: json,
      body: "{}",
    });
    expect(seen.status).toBe(200);
  });

  // FORK 2026-12-12 (mega-chat reminder): the switch answers on the gateway as on the page server.
  it("serves the reminder switch beside the desk file", async () => {
    const deskDir = path.dirname(deskStateFile());
    const md = path.join(deskDir, "megachat-reminder.md");
    const got = await fetch(`${base}/api/tasks/reminder?area=area-one`, { headers: bearer });
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({
      ok: true,
      area: "area-one",
      on: false,
      file: md,
      lastAt: null,
      everyMin: 60,
    });
    const set = await fetch(`${base}/api/tasks/reminder`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ area: "area-one", on: true }),
    });
    expect(await set.json()).toEqual({ ok: true, area: "area-one", on: true, everyMin: 60 });
    const again = await fetch(`${base}/api/tasks/reminder?area=area-one`, { headers: bearer });
    expect(((await again.json()) as { on: boolean }).on).toBe(true);
  });

  it("refuses a seat-less read in a hive", async () => {
    vi.stubEnv("TINKER_REQUIRE_SEAT", "1");
    const res = await fetch(`${base}/api/tasks`, { headers: bearer });
    expect(res.status).toBe(400);
  });
});
