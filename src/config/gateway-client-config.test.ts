import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveGatewayConnectionAuth } from "../gateway/connection-auth.js";
import { buildGatewayConnectionDetailsWithResolvers } from "../gateway/connection-details.js";
import { readGatewayClientConfig } from "./gateway-client-config.js";
import { createConfigIO } from "./io.js";
import type { OpenClawConfig } from "./types.openclaw.js";

// FORK 2026-11-29: `openclaw gateway call` reads the config's read stage (gateway-client-config.ts)
// instead of the validated runtime config. Parity: for each config shape, the gateway URL, its
// source and the auth the call derives are the same from both reads.

const GATEWAY_ENV = [
  "OPENCLAW_GATEWAY_URL",
  "OPENCLAW_GATEWAY_PORT",
  "OPENCLAW_GATEWAY_TOKEN",
  "OPENCLAW_GATEWAY_PASSWORD",
  "CLAWDBOT_GATEWAY_TOKEN",
  "CLAWDBOT_GATEWAY_PASSWORD",
];

async function connection(config: OpenClawConfig, configPath: string) {
  const details = buildGatewayConnectionDetailsWithResolvers({ config, configPath });
  const auth = await resolveGatewayConnectionAuth({ config });
  return {
    url: details.url,
    urlSource: details.urlSource,
    token: auth.token,
    password: auth.password,
  };
}

describe("the config gateway call reads: same URL and auth as the validated config", () => {
  let dir = "";
  let configPath = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-client-config-"));
    configPath = path.join(dir, "openclaw.json");
    vi.stubEnv("OPENCLAW_STATE_DIR", dir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    for (const name of GATEWAY_ENV) {
      vi.stubEnv(name, "");
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cases: Array<{
    name: string;
    files: Record<string, unknown>;
    env?: Record<string, string>;
  }> = [
    {
      name: "a plain token and port, with channels configured",
      files: {
        "openclaw.json": {
          gateway: { port: 19011, bind: "loopback", auth: { mode: "token", token: "tok-plain" } },
          channels: { telegram: { enabled: true, botToken: "123:invented" } },
        },
      },
    },
    {
      name: "an env reference and an $include",
      files: {
        "openclaw.json": { gateway: { $include: "./gateway.json5" } },
        "gateway.json5": { port: 19012, auth: { mode: "token", token: "${GW_FIXTURE_TOKEN}" } },
      },
      env: { GW_FIXTURE_TOKEN: "tok-from-env-ref" },
    },
    {
      name: "env overrides of port and token",
      files: {
        "openclaw.json": { gateway: { port: 19013, auth: { mode: "token", token: "tok-config" } } },
      },
      env: { OPENCLAW_GATEWAY_PORT: "19099", OPENCLAW_GATEWAY_TOKEN: "tok-env" },
    },
    {
      name: "password auth",
      files: {
        "openclaw.json": {
          gateway: { port: 19014, auth: { mode: "password", password: "pw-fixture" } },
        },
      },
    },
    {
      name: "remote mode",
      files: {
        "openclaw.json": {
          gateway: {
            mode: "remote",
            remote: { url: "wss://gw.example.invalid:443", token: "tok-remote" },
          },
        },
      },
    },
  ];

  it.each(cases)("$name", async ({ files, env }) => {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), JSON.stringify(content));
    }
    for (const [k, v] of Object.entries(env ?? {})) {
      vi.stubEnv(k, v);
    }
    const full = createConfigIO().loadConfig();
    const light = await readGatewayClientConfig();
    expect(light.configPath).toBe(configPath);
    const want = await connection(full, configPath);
    expect(want.url).toMatch(/^wss?:\/\//);
    expect(await connection(light.config, light.configPath)).toEqual(want);
  });
});
