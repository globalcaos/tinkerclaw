import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCspReportHandler } from "../../extensions/tinkerclaw-tinker/page-csp-api.mjs";

// 2026-12-23: scripts/tinker-prod-ui.mjs sends the chat page too, so it carries the same Content-Security-Policy as the
// gateway plugin (extensions/tinkerclaw-tinker/page-csp.test.ts). The real script runs here, in a root and a home of its own.

const REPO = path.resolve(import.meta.dirname, "../..");
const BASE_POLICY =
  "object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'; manifest-src 'none'";

let tmp: string;
let child: ChildProcess;
let base: string;
let printed = "";
const configFile = () => path.join(tmp, "home", ".openclaw", "openclaw.json");
const configure = (csp?: string) =>
  fs.writeFileSync(
    configFile(),
    JSON.stringify({
      gateway: { auth: { token: "test-gateway-token" } },
      plugins: { entries: { "tinkerclaw-tinker": { config: csp ? { csp } : {} } } },
    }),
  );

async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prod-ui-csp-"));
  const root = path.join(tmp, "root");
  const dist = path.join(root, "tinker-ui", "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.mkdirSync(path.join(root, "scripts"));
  const policy = "extensions/tinkerclaw-tinker/page-csp-api.mjs";
  fs.mkdirSync(path.dirname(path.join(root, policy)), { recursive: true });
  fs.copyFileSync(path.join(REPO, policy), path.join(root, policy));
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  const script = path.join(root, "scripts", "tinker-prod-ui.mjs");
  fs.copyFileSync(path.join(REPO, "scripts", "tinker-prod-ui.mjs"), script);
  fs.symlinkSync(path.join(REPO, "scripts", "lib"), path.join(root, "scripts", "lib"));
  fs.writeFileSync(path.join(dist, "index.html"), "<html><head></head><body></body></html>");
  fs.writeFileSync(path.join(dist, "assets", "app.js"), "1;".repeat(1000));
  configure();
  const [port, noGateway] = [await freePort(), await freePort()];
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      HOME: path.join(tmp, "home"),
      TINKER_PROD_PORT: String(port),
      TINKER_GATEWAY_PORT: String(noGateway),
    },
    stdio: ["ignore", "pipe", "ignore"],
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (d) => {
      printed += String(d);
      if (printed.includes("production Tinker")) {
        resolve();
      }
    });
    child.on("exit", (code) => reject(new Error(`tinker-prod-ui exited with ${code}`)));
  });
}, 60_000);

afterAll(() => {
  child?.removeAllListeners("exit");
  child?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const send = (body: string, origin = base) =>
  fetch(`${base}/tinker/api/csp-report`, {
    method: "POST",
    headers: { "Content-Type": "application/csp-report", Origin: origin },
    body,
  });
const report = (blocked: string) =>
  JSON.stringify({
    "csp-report": {
      "document-uri": "about",
      "effective-directive": "script-src-elem",
      "blocked-uri": blocked,
      disposition: "report",
    },
  });

describe("tinker-prod-ui's Content-Security-Policy", () => {
  it("the page: the safe part is enforced, the full policy is report-only and lets its own script run", async () => {
    for (const address of ["/tinker/", "/tinker/index.html", "/tinker/some/view"]) {
      const res = await fetch(base + address);
      expect(res.headers.get("content-security-policy"), address).toBe(BASE_POLICY);
      const nonce = /<script nonce="([^"]+)">window\.__TINKER_CONFIG=/.exec(await res.text())![1];
      const full = res.headers.get("content-security-policy-report-only")!.split("; ");
      expect(full, address).toContain(`script-src 'self' 'nonce-${nonce}'`);
      expect(full.join("; "), address).toContain(BASE_POLICY);
    }
  });

  it("its files, packed or not, and what is not found carry the safe part only", async () => {
    for (const [address, encoding] of [
      ["/tinker/assets/app.js", "gzip"],
      ["/tinker/assets/app.js", "identity"],
      ["/tinker/assets/none.js", "identity"],
    ]) {
      const res = await fetch(base + address, { headers: { "Accept-Encoding": encoding } });
      expect(res.headers.get("content-security-policy"), address).toBe(BASE_POLICY);
      expect(res.headers.get("content-security-policy-report-only"), address).toBeNull();
    }
  });

  it("the plugin's setting csp: enforce holds from the next load, with no restart", async () => {
    configure("enforce");
    const res = await fetch(`${base}/tinker/`);
    configure();
    const nonce = /nonce="([^"]+)"/.exec(await res.text())![1];
    expect(res.headers.get("content-security-policy")).toContain(
      `script-src 'self' 'nonce-${nonce}'`,
    );
    expect(res.headers.get("content-security-policy-report-only")).toBeNull();
  });

  it("reports: this page's and its sandboxed cards' are logged; another site's and a huge one are refused", async () => {
    expect((await send(report("inline"))).status).toBe(204);
    expect((await send(report("eval"), "null")).status).toBe(204);
    expect((await send(report("https://other.example/x"), "https://other.example")).status).toBe(
      403,
    );
    expect((await send(report(`https://huge.example/${"a".repeat(300_000)}`))).status).toBe(413);
    await expect
      .poll(() => printed.split("\n").filter((l) => l.startsWith("[csp]")))
      .toEqual([
        "[csp] would block script-src-elem: inline in a sandboxed frame",
        "[csp] would block script-src-elem: eval in a sandboxed frame",
      ]);
  });
});

describe("the report log's limits", () => {
  it("a line comes back after an hour, and new ones are written again after a minute", async () => {
    let clock = 1_000_000;
    const lines: string[] = [];
    const handle = createCspReportHandler((l) => lines.push(l), { perMinute: 2, now: () => clock });
    const server = http.createServer((req, res) => void handle(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const post = (blocked: string) =>
      fetch(address, { method: "POST", body: report(blocked) }).then((r) => r.status);
    try {
      for (const blocked of ["a", "a", "b", "c", "d"]) {
        expect(await post(blocked)).toBe(204);
      }
      expect(lines).toHaveLength(3); // a, b, and that the rest are dropped
      clock += 60_000;
      await post("c");
      await post("a");
      expect(lines.slice(3)).toEqual([expect.stringContaining(": c in")]);
      clock += 3_600_000;
      await post("a");
      expect(lines.at(-1)).toContain(": a in");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
