import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectErrorCode, sendWithHostWait } from "./host-wait.js";

const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function listen(port = 0): Promise<number> {
  const server = http.createServer((_req, res) => res.end("{}"));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const port = await listen();
  await new Promise((resolve) => servers.pop()!.close(resolve));
  return port;
}

// The session runner retries any message that matches this (pi-coding-agent _isRetryableError).
const RUNNER_RETRY =
  /overloaded|provider.?returned.?error|rate.?limit|too many requests|429|500|502|503|504|service.?unavailable|server.?error|internal.?error|network.?error|connection.?error|connection.?refused|connection.?lost|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|ended without|http2 request did not get a response|timed? out|timeout|terminated|retry delay/i;

describe("sendWithHostWait", () => {
  it("waits for a host that comes back, then sends once more", async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const send = vi.fn(async () => (await fetch(`${baseUrl}/api/chat`)).status);
    setTimeout(() => void listen(port), 60);
    await expect(sendWithHostWait({ baseUrl, send, pollMs: 20, waitMs: 5000 })).resolves.toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("sends once when the host stays away, and fails with words the runner does not retry", async () => {
    const baseUrl = `http://127.0.0.1:${await freePort()}`;
    const send = vi.fn(async () => await fetch(`${baseUrl}/api/chat`));
    const err = await sendWithHostWait({ baseUrl, send, pollMs: 10, waitMs: 50 }).catch((e) => e);
    expect(send).toHaveBeenCalledTimes(1);
    expect(err.message).toContain("Local model host is unreachable");
    expect(err.message.replace(/:\d+/, "")).not.toMatch(RUNNER_RETRY);
  });

  it("leaves model errors and remote hosts alone", async () => {
    const modelError = new Error("404 model not found");
    await expect(
      sendWithHostWait({ baseUrl: "http://127.0.0.1:1", send: () => Promise.reject(modelError) }),
    ).rejects.toBe(modelError);
    const refused = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    await expect(
      sendWithHostWait({ baseUrl: "https://ollama.com", send: () => Promise.reject(refused) }),
    ).rejects.toBe(refused);
    expect(connectErrorCode(refused)).toBe("ECONNREFUSED");
  });
});
