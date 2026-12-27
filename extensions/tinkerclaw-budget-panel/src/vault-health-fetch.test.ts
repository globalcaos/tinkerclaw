import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchVaultHealth } from "./claude-accounts.js";

// The vault speaks https; here its client asks plain local servers, over real sockets.
vi.mock("node:https", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:https")>()),
  get: (await import("node:http")).get,
}));

let dir: string;
const servers: Server[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vault-health-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function serve(answer: RequestListener): Promise<{ url: string }> {
  const server = createServer(answer);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function clientFile(endpoints: unknown): string {
  const file = join(dir, "client.json");
  writeFileSync(file, JSON.stringify({ endpoints }));
  return file;
}

describe("fetchVaultHealth", () => {
  it("asks the next endpoint when the first breaks off in the middle of its answer", async () => {
    const broken = await serve((_req, res) => {
      res.writeHead(200, { "content-length": "1000" });
      res.write('{"logins":[', () => res.socket?.end());
    });
    const backup = await serve((_req, res) => {
      res.end(JSON.stringify({ node: "backup", logins: [] }));
    });
    const health = await fetchVaultHealth(clientFile([broken, backup]));
    expect(health?.node).toBe("backup");
  }, 10_000);

  it("reads a client file whose endpoints are no list as no vault", async () => {
    const file = clientFile({ url: "https://vault.invalid" });
    await expect(fetchVaultHealth(file)).resolves.toBeUndefined();
  });
});
