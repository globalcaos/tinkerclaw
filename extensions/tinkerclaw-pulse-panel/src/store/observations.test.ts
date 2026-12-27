import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../../api.js";
import { registerPulsePanelMethods } from "../gateway.js";
import { resolveControlPanelConfig } from "../paths.js";
import { closeDb } from "./db.js";
import { addMetric, listMetrics, queryObservations, recordObservation } from "./observations.js";

let dataDir: string;
let cfg: ReturnType<typeof resolveControlPanelConfig>;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-obs-test-"));
  cfg = resolveControlPanelConfig({ dataDir });
  addMetric(cfg, { id: "m", class: "SNAPSHOT", source: "test:x" });
  for (const ts of [1, 2, 3]) {
    recordObservation(cfg, { metric_id: "m", value: ts, ts });
  }
});
afterEach(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("queryObservations", () => {
  const tsOf = (limit?: number) =>
    queryObservations(cfg, { metric_id: "m", limit }).map((o) => o.ts);

  it("gives the newest points up to the limit", () => {
    expect(tsOf(2)).toEqual([3, 2]);
    expect(tsOf()).toEqual([3, 2, 1]);
  });

  it("a negative or broken limit does not read the whole series or fail", () => {
    expect(tsOf(-1)).toEqual([]);
    expect(tsOf(2.9)).toEqual([3, 2]);
    expect(tsOf(Number.NaN)).toEqual([3, 2, 1]);
    expect(tsOf(Number.POSITIVE_INFINITY)).toEqual([3, 2, 1]);
  });
});

type Handler = (arg: unknown) => Promise<void> | void;

/** What the gateway method answers: `[ok, payload, error]`. */
async function ask(method: string, params: Record<string, unknown>) {
  const methods = new Map<string, Handler>();
  registerPulsePanelMethods({
    api: {
      logger: { info: () => {} },
      registerGatewayMethod: (name: string, handler: Handler) => methods.set(name, handler),
    } as unknown as OpenClawPluginApi,
    cfg,
  });
  const respond = vi.fn();
  await methods.get(method)!({ params, respond });
  return respond.mock.calls[0];
}

describe("pulsepanel.query", () => {
  // The clock was ahead for some minutes, or a record call had a wrong time: the page showed that point as the newest.
  it("leaves out a point later than now, unless the call asks for that time", async () => {
    const ahead = Date.now() + 30 * 86_400_000;
    recordObservation(cfg, { metric_id: "m", value: 99, ts: ahead });
    const values = async (params: Record<string, unknown>) =>
      (await ask("pulsepanel.query", { id: "m", ...params }))[1].observations.map(
        (o: { value: number }) => o.value,
      );
    expect(await values({})).toEqual([3, 2, 1]);
    expect(await values({ to_ts: ahead })).toEqual([99, 3, 2, 1]);
  });
});

describe("pulsepanel.metrics.retire", () => {
  it("refuses a date it cannot read instead of ending the metric now", async () => {
    const retire = (retiredAt: unknown) => ask("pulsepanel.metrics.retire", { id: "m", retiredAt });
    expect(await retire("2026-01-01")).toEqual([
      false,
      undefined,
      expect.objectContaining({ code: "invalid_argument" }),
    ]);
    expect(listMetrics(cfg)[0].retired_at).toBeNull();
    expect(await retire(1_700_000_000_000)).toEqual([
      true,
      { ok: true, id: "m", retiredAt: 1_700_000_000_000 },
    ]);
  });
});
