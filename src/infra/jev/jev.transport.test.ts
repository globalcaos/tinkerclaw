import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchTransport, JevClient, type JevTransport } from "./jev.js";
import type { JevQuestion } from "./types.js";

// 2026-12-17: 122 journal lines read "[jev] ask failed cause=no-answers status=200" while the Jev API answered a
// probe in 239 ms with a full body. The 1 s ceiling fired after the headers and before the body (the gateway's event
// loop was blocked 1-4 s at the time), `res.json()` threw, and the transport returned `json: undefined`, which the
// client read as "Jev answered 200 with no answers". A call cut by its own timeout is a timeout.

let server: Server | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
});

/** A server that sends status and headers at once, then the JSON body after `bodyDelayMs`. */
async function slowBodyServer(bodyDelayMs: number): Promise<string> {
  server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.flushHeaders();
    const t = setTimeout(
      () => res.end(JSON.stringify({ answers: { a: { noul: 0.9 } } })),
      bodyDelayMs,
    );
    res.on("close", () => clearTimeout(t));
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", () => done()));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1/systemone`;
}

// The first fetch in a process loads undici, which can take longer than a short timeout on a Pi; the abort would then
// land before the headers and pass through the old timeout path. Warm it up so these tests cut the BODY.
beforeAll(async () => {
  const url = await slowBodyServer(0);
  await fetchTransport.post(url, {}, {}, 10_000);
  await new Promise<void>((done) => server!.close(() => done()));
  server = undefined;
});

describe("fetchTransport", () => {
  it("reports a timeout when the ceiling fires after the headers, before the body", async () => {
    const url = await slowBodyServer(1_500);
    await expect(fetchTransport.post(url, {}, {}, 300)).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });

  it("still returns the parsed body when it arrives in time", async () => {
    const url = await slowBodyServer(10);
    const res = await fetchTransport.post(url, {}, {}, 2_000);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ answers: { a: { noul: 0.9 } } });
  });
});

const q: JevQuestion = {
  id: "a",
  version: 1,
  type: "noul",
  criteria: {},
  instructions: "x",
  fields: [],
};

function clientWith(transport: JevTransport) {
  return new JevClient({
    transport,
    apiKey: () => "tok",
    baseUrl: "http://jev.test",
    model: "m",
    buildState: () => ({}),
  });
}

describe("JevClient no-answers line", () => {
  it("names the top-level fields of a 200 body that has no answers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = clientWith({
      post: async () => ({ status: 200, json: { model: "jev-x", usage: {} }, ms: 5 }),
    });
    await c.ask({ id: "s1" } as never, [q]);
    const line = warn.mock.calls.map((a) => String(a[0])).find((l) => l.includes("no-answers"));
    expect(line).toContain("body=model+usage");
  });

  it("says when a 200 body was not JSON", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = clientWith({ post: async () => ({ status: 200, json: undefined, ms: 5 }) });
    await c.ask({ id: "s1" } as never, [q]);
    const line = warn.mock.calls.map((a) => String(a[0])).find((l) => l.includes("no-answers"));
    expect(line).toContain("body=undefined");
  });

  it("files a body cut by the ceiling as a timeout, not as an empty answer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const url = await slowBodyServer(1_500);
    const c = new JevClient({
      transport: {
        post: (_u, body, headers) => fetchTransport.post(url, body, headers, 300),
      },
      apiKey: () => "tok",
      baseUrl: "http://jev.test",
      model: "m",
      buildState: () => ({}),
    });
    const [v] = await c.ask({ id: "s1" } as never, [q]);
    expect(v?.skipped).toBe("timeout");
    expect(warn.mock.calls.some((a) => String(a[0]).includes("no-answers"))).toBe(false);
  });
});
