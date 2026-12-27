// Use the desktop's one-time browser link and signed device handshake from a source checkout.
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { defaults, request, run } from "../apps/windows/runtime/start.mjs";

if (!fs.existsSync(join(import.meta.dirname, "../tinker-ui/dist/index.html"))) {
  throw Error("Run ./scripts/setup.sh and choose production to build Tinker first.");
}

const state =
  process.env.OPENCLAW_STATE_DIR || join(process.env.OPENCLAW_HOME || os.homedir(), ".openclaw");
const config = process.env.OPENCLAW_CONFIG_PATH || join(state, "openclaw.json");
const home = join(state, "tinker-local");
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
if (!fs.existsSync(config)) {
  const { gateway } = defaults(state);
  const plugins = { entries: { "tinkerclaw-tinker": { enabled: true } } };
  fs.writeFileSync(config, JSON.stringify({ gateway, plugins }, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
}
function open({ url }) {
  console.log("Open this private link within 30 seconds. Keep this terminal open.\n" + url);
}
const running = await request(home, "status");
if (running.ready) {
  open(running);
} else if (running.stopped) {
  const entry = join(import.meta.dirname, "..", "openclaw.mjs");
  const env = {
    ...process.env,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_NO_RESPAWN: "1",
    NODE_DISABLE_COMPILE_CACHE: "1",
  };
  await run(env, { home, entry, onReady: open });
} else {
  throw Error("Tinker is starting or stopping. Try again in a moment.");
}
