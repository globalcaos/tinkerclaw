import { acquireSideRun } from "openclaw/plugin-sdk/fork-side-runs";
import { beforeEach, describe, expect, it } from "vitest";
// Test-only reset of the shared governor state.
import { __testing } from "../../../src/infra/side-run-governor.js";
import { registerSideRunsMethod } from "./side-runs.js";

describe("diag.sideRuns", () => {
  beforeEach(() => {
    __testing.reset({ readFiles: () => ({}) });
  });

  it("answers the governor's counts per kind", async () => {
    let handler: ((o: { respond: (...a: unknown[]) => void }) => Promise<void>) | undefined;
    let scope: string | undefined;
    registerSideRunsMethod({
      registerGatewayMethod: (name: string, h: typeof handler, opts: { scope: string }) => {
        if (name === "diag.sideRuns") {
          handler = h;
          scope = opts.scope;
        }
      },
    } as never);
    const lease = await acquireSideRun({ kind: "fractal", id: "fractal-x" });
    let answer: unknown[] = [];
    await handler!({ respond: (...a: unknown[]) => void (answer = a) });
    lease!.release();
    expect(scope).toBe("operator.read");
    expect(answer[0]).toBe(true);
    expect(answer[1]).toMatchObject({
      enabled: true,
      kinds: { fractal: { requested: 1, granted: 1, running: 1, dropped: 0 } },
      running: [{ kind: "fractal", id: "fractal-x" }],
    });
  });
});
