/** The /budget page prints text from the usage files, which other programs write. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import register from "../index.js";

type Route = {
  path: string;
  handler: (
    req: { headers: Record<string, string>; socket: { remoteAddress?: string } },
    res: { writeHead: () => void; end: (body: string) => void },
  ) => Promise<unknown>;
};

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "budget-page-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 503 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("shows markup from a usage file as text", async () => {
  const memory = path.join(home, ".openclaw", "workspace", "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(
    path.join(memory, "claude-usage.json"),
    JSON.stringify({ mode: "subscription", tier: "<img src=x onerror=run()>", monthly_fee: 20 }),
  );
  const routes: Route[] = [];
  register({
    config: {},
    log: { info: () => {} },
    registerGatewayMethod: () => {},
    registerHttpRoute: (route: Route) => routes.push(route),
    registerTool: () => {},
  } as never);

  let page = "";
  await routes
    .find((route) => route.path === "/budget")!
    // A visitor from another computer: the page reads only the usage files, as here, and asks no provider.
    .handler(
      { headers: {}, socket: { remoteAddress: "203.0.113.7" } },
      { writeHead: () => {}, end: (body) => (page = body) },
    );
  expect(page).toContain("Claude (&lt;img src=x onerror=run()&gt;)");
  expect(page).not.toContain("<img");
});
