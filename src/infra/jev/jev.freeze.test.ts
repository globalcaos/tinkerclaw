import { type ChildProcess, spawn } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CircuitBreaker } from "./breaker.js";
import { fetchTransport, JevClient, type JevTransport } from "./jev.js";
import type { JevQuestion } from "./types.js";

// 2026-12-21: gateway freezes were read as a silent Jev. The server is its own process, as Jev is: it keeps answering
// while this process is blocked.
let child: ChildProcess;
let base = "";

beforeAll(async () => {
  child = spawn(process.execPath, [
    "-e",
    `const s=require("http").createServer((q,r)=>{q.resume();setTimeout(()=>{r.setHeader("content-type","application/json");r.end('{"answers":{"a":{"noul":0.9}}}')},Number(q.url.slice(1)))});s.listen(0,"127.0.0.1",()=>console.log(s.address().port))`,
  ]);
  const port = await new Promise<string>((done) =>
    child.stdout!.once("data", (d) => done(String(d).trim())),
  );
  base = `http://127.0.0.1:${port}/`;
  await fetchTransport.post(`${base}0`, {}, {}, 10_000);
});
afterAll(() => {
  child.kill();
});

function freeze(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* block the event loop */
  }
}

/** Freezes outside the timers phase, as real work does: only then does Node serve the expired clock before the socket. */
async function freezeDuringCall(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, 40));
  await new Promise<void>((r) =>
    setImmediate(() => {
      freeze(ms);
      r();
    }),
  );
}

describe("fetchTransport across a freeze", () => {
  it("reads an answer that arrived while the event loop was blocked past the limit", async () => {
    const call = fetchTransport.post(`${base}100`, {}, {}, 400);
    await freezeDuringCall(700);
    await expect(call).resolves.toMatchObject({ status: 200 });
  });

  it("marks a timeout as stalled only when the loop was blocked", async () => {
    const frozen = fetchTransport.post(`${base}5000`, {}, {}, 400);
    await freezeDuringCall(700);
    await expect(frozen).rejects.toMatchObject({ name: "TimeoutError", stalled: true });
  });

  it("a slow Jev on a free loop still fails at the limit", async () => {
    const t0 = Date.now();
    await expect(fetchTransport.post(`${base}5000`, {}, {}, 400)).rejects.toMatchObject({
      name: "TimeoutError",
      stalled: false,
    });
    expect(Date.now() - t0).toBeLessThan(550);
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

function setup(post: JevTransport["post"]) {
  const clock = { now: 1_000 };
  const breaker = new CircuitBreaker({ now: () => clock.now });
  const reports: boolean[] = [];
  const client = new JevClient({
    transport: { post },
    apiKey: () => "tok",
    baseUrl: "http://jev.test",
    model: "m",
    buildState: () => ({}),
    now: () => clock.now,
    breaker,
    report: (r) => reports.push(r.ok),
  });
  const ask = (id: string) => client.ask({ id } as never, [{ ...q, id: "a", version: 1 }]);
  return { clock, breaker, reports, ask, client };
}
const timeout = (stalled: boolean) =>
  Object.assign(new Error("t"), { name: "TimeoutError", stalled });

describe("the breaker counts Jev's failures, not ours", () => {
  it("stalled timeouts never open it, and are still a timeout to the caller", async () => {
    const m = setup(async () => Promise.reject(timeout(true)));
    for (let i = 0; i < 5; i++) expect((await m.ask(`s${i}`))[0]?.skipped).toBe("timeout");
    expect(m.breaker.state).toBe("closed");
    expect(m.reports).toEqual([]);
  });

  it("three separate real timeouts still open it", async () => {
    const m = setup(async () => {
      m.clock.now += 1_000;
      throw timeout(false);
    });
    for (let i = 0; i < 3; i++) await m.ask(`s${i}`);
    expect(m.breaker.state).toBe("open");
    expect((await m.ask("s4"))[0]?.skipped).toBe("breaker-open");
  });

  it("calls that fail together are one failure, and a straggler does not restart the wait", () => {
    let now = 0;
    const b = new CircuitBreaker({ now: () => now });
    now = 1_000;
    b.recordFailure(0);
    b.recordFailure(10);
    b.recordFailure(20);
    expect(b.state).toBe("closed");
    now = 2_000;
    b.recordFailure(1_100);
    now = 3_100;
    b.recordFailure(2_050);
    expect(b.state).toBe("open");
    now = 3_900;
    b.recordFailure(2_900);
    expect(b.retryAt).toBe(33_100);
    now = 33_200;
    expect(b.isOpen()).toBe(false);
    now = 34_200;
    b.recordFailure(33_200);
    expect(b.state).toBe("open");
  });

  it("a stalled probe, or one answered from the cache, frees the probe slot", async () => {
    let mode: "ok" | "real" | "stalled" = "ok";
    const m = setup(async () => {
      m.clock.now += 100;
      if (mode === "ok") return { status: 200, json: { answers: { a: { noul: 0.9 } } }, ms: 5 };
      throw timeout(mode === "stalled");
    });
    const other = { ...q, version: 2 };
    await m.ask("s0");
    mode = "real";
    for (let i = 0; i < 3; i++) await m.client.ask({ id: "x" } as never, [other]);
    expect(m.breaker.state).toBe("open");
    m.clock.now += 31_000;
    expect((await m.ask("s1"))[0]?.cacheHit).toBe(true);
    mode = "stalled";
    expect((await m.client.ask({ id: "x" } as never, [other]))[0]?.skipped).toBe("timeout");
    mode = "ok";
    expect((await m.client.ask({ id: "x" } as never, [other]))[0]?.skipped).toBeUndefined();
    expect(m.breaker.state).toBe("closed");
  });
});
