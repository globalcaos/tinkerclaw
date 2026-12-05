import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";

const ensure = vi.hoisted(() => vi.fn(async (_opts: object) => ({ stop: async () => {} })));
vi.mock("openclaw/plugin-sdk/fork-browser-relay", () => ({
  ensureChromeExtensionRelayServer: ensure,
}));

it("gives the relay the folder of the extension, so browsers can update from it", async () => {
  let start = async () => {};
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const api = {
    config: {},
    logger,
    on: (event: string, handler: () => Promise<void>) => {
      if (event === "gateway_start") {
        start = handler;
      }
    },
  };
  plugin.register(api as never);
  await start();
  const { extensionFiles } = ensure.mock.calls[0][0] as {
    extensionFiles: { dir: string; warn: (message: string) => void };
  };
  const manifest = fs.readFileSync(path.join(extensionFiles.dir, "manifest.json"), "utf8");
  expect(JSON.parse(manifest)).toMatchObject({ name: "Tinkerclaw Browser Relay" });
  extensionFiles.warn("no files");
  expect(logger.warn).toHaveBeenCalledWith("[tinkerclaw-browser-relay] no files");
});
