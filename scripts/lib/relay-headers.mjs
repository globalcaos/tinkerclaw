// The browser relay answers 401 to whoever lists or drives its tabs without its token, callers on this machine
// included, when the relay plugin owns the port (extensions/tinkerclaw-browser-relay, src/browser/extension-relay.ts).
// The block between the markers is copied VERBATIM into the skills that talk to the relay, since a published skill
// cannot import this file; test/scripts/relay-headers.test.ts checks every copy and runs each one against a real relay.
import { resolveConfigRef } from "./config-ref.mjs";
// --- relayHeaders: begin (keep identical in every copy) ---
// The header for a browser relay on this machine; {} for any other address or when no gateway token is found. What is
// sent is a key derived for this one port, so the gateway token itself never leaves this process.
function relayHeaders(relayUrl) {
  try {
    const { hostname, port } = new URL(relayUrl);
    if (!/^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(hostname)) {
      return {};
    }
    let token = process.env.OPENCLAW_GATEWAY_TOKEN;
    if (!token) {
      const p = process
        .getBuiltinModule("node:path")
        .join(process.getBuiltinModule("node:os").homedir(), ".openclaw", "openclaw.json");
      const config = JSON.parse(process.getBuiltinModule("node:fs").readFileSync(p, "utf8"));
      token = resolveConfigRef(config?.gateway?.auth?.token);
    }
    if (!token) {
      return {};
    }
    const key = process
      .getBuiltinModule("node:crypto")
      .createHmac("sha256", token)
      .update(`openclaw-extension-relay-v1:${port}`)
      .digest("hex");
    return { "x-openclaw-relay-token": key };
  } catch {
    return {};
  }
}
// --- relayHeaders: end ---
export { relayHeaders };
