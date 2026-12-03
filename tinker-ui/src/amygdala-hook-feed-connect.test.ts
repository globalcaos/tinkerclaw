import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The hook feed is read on every connect (2026-11-22). A held step's Allow button needs its hook row on the page. The
 * live `amygdala.hook` event brings it, and the gateway can send that event only after a page has called
 * `amygdala.feed` (that call hands the plugin the broadcast). A reconnect over a loaded page used to skip the call, so
 * after a gateway restart no open page could get the button. app.ts cannot be loaded in a test, so this reads its
 * source, as seat.test.ts does.
 */
describe("the hook feed on connect", () => {
  const srcRoot = ["tinker-ui/src", "src"]
    .map((p) => join(process.cwd(), p))
    .find((p) => existsSync(join(p, "app.ts")));
  if (!srcRoot) throw new Error(`tinker-ui/src not found from ${process.cwd()}`);
  const app = readFileSync(join(srcRoot, "app.ts"), "utf8").replace(/\/\/.*$/gm, "");
  // The hello handler, from the subscription it re-issues to the Jev chip it refreshes.
  const from = app.indexOf('req("sessions.subscribe"');
  const hello = app.slice(from, app.indexOf("jevChip.onConnected()", from));

  it("finds the hello handler", () => {
    expect(from).toBeGreaterThan(0);
    expect(hello.length).toBeGreaterThan(0);
    expect(hello.length).toBeLessThan(2000);
  });

  it("asks for amygdala.feed on a reconnect too, not only on a fresh page", () => {
    expect(hello).toMatch(/^\s*void fetchAmygdalaAll\(\);/m);
    // The old gate: `if (!reconnectOverLoadedPage || amygdalaAll.length === 0) { void fetchAmygdalaAll(); }`.
    expect(hello).not.toMatch(/amygdalaAll\.length === 0/);
    expect(hello).not.toMatch(/if \([^)]*\)\s*\{\s*void fetchAmygdalaAll\(\);/);
  });

  it("the read seeds the inline hook rows", () => {
    const fetchFn = app.slice(app.indexOf("async function fetchAmygdalaAll()"));
    expect(fetchFn.slice(0, 600)).toMatch(/req<[^(]*\("amygdala\.feed"/);
    expect(fetchFn.slice(0, 600)).toMatch(/amyUi\.onHookAction\(row\)/);
  });
});
