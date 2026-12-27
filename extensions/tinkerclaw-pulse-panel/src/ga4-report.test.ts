/**
 * FORK 2026-11-21 — `pulsepanel.ga4.report`: where the website visits came from.
 *
 * Drives the registered gateway handler against a temp store. GA4 is a fake:
 * a throwaway service-account file with a freshly generated key, and a stubbed
 * `fetch` that answers the token exchange and the runReport call.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { registerPulsePanelMethods } from "./gateway.js";
import { resolveControlPanelConfig } from "./paths.js";
import { configurePollerCredentials } from "./pollers/credentials.js";
import { closeDb, getDb } from "./store/db.js";
import { addMetric } from "./store/observations.js";

let tmpDirs: string[] = [];

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-ga4-report-test-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  vi.unstubAllGlobals();
  configurePollerCredentials({});
  closeDb();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tmpDirs = [];
});

function fakeServiceAccount(): string {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
  const file = path.join(tmpDir(), "sa.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      client_email: "fake@example.invalid",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    }),
  );
  return file;
}

type Handler = (arg: { params?: Record<string, unknown>; respond: Respond }) => Promise<void>;
type Respond = (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;

/** Registers the plugin's methods on a fake api with one ga4.sessions metric. */
function setup(source = "ga4.sessions:529436250") {
  const cfg = resolveControlPanelConfig({ dataDir: tmpDir() });
  getDb(cfg);
  addMetric(cfg, {
    id: "graph.website.visits.daily",
    class: "SNAPSHOT",
    source,
    cadence_seconds: 3600,
  });
  const handlers = new Map<string, { handler: Handler; scope: string }>();
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const api = {
    logger,
    registerGatewayMethod: (name: string, handler: Handler, opts: { scope: string }) =>
      handlers.set(name, { handler, scope: opts.scope }),
  } as unknown as OpenClawPluginApi;
  registerPulsePanelMethods({ api, cfg });
  const call = async (name: string, params: Record<string, unknown>) => {
    const out: { ok?: boolean; payload?: unknown; error?: { code: string; message: string } } = {};
    await handlers.get(name)!.handler({
      params,
      respond: (ok, payload, error) => Object.assign(out, { ok, payload, error }),
    });
    return out;
  };
  return { handlers, call, logger };
}

function stubGa4(answer: object) {
  const reports: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    if (url.startsWith("https://oauth2.googleapis.com/")) {
      return new Response(JSON.stringify({ access_token: "fake-token", expires_in: 0 }));
    }
    reports.push({ url, ...JSON.parse(init?.body ?? "{}") });
    return new Response(JSON.stringify(answer));
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, reports };
}

const base = { property: "529436250", startDate: "28daysAgo", endDate: "yesterday" };

describe("pulsepanel.ga4.report", () => {
  it("is registered read-only under both names", () => {
    const { handlers } = setup();
    expect(handlers.get("pulsepanel.ga4.report")?.scope).toBe("operator.read");
    expect(handlers.get("control-panel.ga4.report")?.scope).toBe("operator.read");
  });

  it("maps GA4 rows to named dims and values", async () => {
    configurePollerCredentials({ ga4ServiceAccountFile: fakeServiceAccount() });
    const { call } = setup();
    const { reports } = stubGa4({
      rowCount: 7,
      rows: [
        {
          dimensionValues: [{ value: "google" }, { value: "organic" }],
          metricValues: [{ value: "42" }, { value: "30" }],
        },
        {
          dimensionValues: [{ value: "(direct)" }, { value: "(none)" }],
          metricValues: [{ value: "9" }, { value: "8" }],
        },
      ],
    });
    const res = await call("pulsepanel.ga4.report", {
      ...base,
      dimensions: ["sessionSource", "sessionMedium"],
      metrics: ["sessions", "activeUsers"],
      limit: 500,
    });
    expect(res.ok).toBe(true);
    expect(res.payload).toEqual({
      rowCount: 7,
      rows: [
        {
          dims: { sessionSource: "google", sessionMedium: "organic" },
          values: { sessions: 42, activeUsers: 30 },
        },
        {
          dims: { sessionSource: "(direct)", sessionMedium: "(none)" },
          values: { sessions: 9, activeUsers: 8 },
        },
      ],
    });
    expect(reports).toHaveLength(1);
    expect(reports[0].url).toContain("/properties/529436250:runReport");
    expect(reports[0].dimensions).toEqual([{ name: "sessionSource" }, { name: "sessionMedium" }]);
    expect(reports[0].dateRanges).toEqual([{ startDate: "28daysAgo", endDate: "yesterday" }]);
    expect(reports[0].limit).toBe(200); // capped
  });

  it("defaults to sessions and a limit of 50", async () => {
    configurePollerCredentials({ ga4ServiceAccountFile: fakeServiceAccount() });
    const { call } = setup();
    const { reports } = stubGa4({ rows: [] });
    const res = await call("control-panel.ga4.report", { ...base, dimensions: ["country"] });
    expect(res).toMatchObject({ ok: true, payload: { rows: [], rowCount: 0 } });
    expect(reports[0].metrics).toEqual([{ name: "sessions" }]);
    expect(reports[0].limit).toBe(50);
  });

  it("knows the property of a metric whose source has a space in it, which is polled too", async () => {
    configurePollerCredentials({ ga4ServiceAccountFile: fakeServiceAccount() });
    const { call } = setup("ga4.sessions: 529436250");
    stubGa4({ rows: [] });
    expect(await call("pulsepanel.ga4.report", base)).toMatchObject({ ok: true });
  });

  it("refuses a property no ga4.sessions metric uses, without calling GA4", async () => {
    const { call } = setup();
    const { fetchMock } = stubGa4({ rows: [] });
    const res = await call("pulsepanel.ga4.report", { ...base, property: "111" });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("invalid_argument");
    expect(res.error?.message).toMatch(/111/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ dimensions: ["userId"] }, /dimension userId is not allowed/],
    [{ dimensions: ["date", "country", "pagePath", "deviceCategory"] }, /at most 3/],
    [{ metrics: ["totalRevenue"] }, /metric totalRevenue is not allowed/],
    [{ startDate: "last week" }, /startDate/],
    [{ limit: 0 }, /limit/],
  ])("refuses %j without calling GA4", async (extra, message) => {
    const { call } = setup();
    const { fetchMock } = stubGa4({ rows: [] });
    const res = await call("pulsepanel.ga4.report", { ...base, ...extra });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("invalid_argument");
    expect(res.error?.message).toMatch(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
