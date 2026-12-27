import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { createPrefrontalHttpHandler } from "../prefrontal-http.js";

function request(url: string, host?: string) {
  const reply: { status?: number; body?: unknown } = {};
  const res = {
    writeHead: (status: number) => void (reply.status = status),
    end: (body?: string) => void (reply.body = body && JSON.parse(body)),
  } as unknown as ServerResponse;
  const handle = createPrefrontalHttpHandler((session) => ({
    active: false,
    sessionFilter: session,
    root: null,
  }));
  const handled = handle({ url, method: "GET", headers: { host } } as IncomingMessage, res);
  return { handled, ...reply };
}

describe("GET /api/prefrontal/tree", () => {
  it.each(["localhost:18789", "[::1", undefined])(
    "answers whatever the Host header is: %s",
    (host) => {
      expect(request("/api/prefrontal/tree?session=a", host)).toEqual({
        handled: true,
        status: 200,
        body: { active: false, sessionFilter: "a", root: null },
      });
    },
  );

  it("answers 400 when the address itself cannot be read", () => {
    expect(request("//[", "localhost")).toMatchObject({ handled: true, status: 400 });
  });

  it("leaves other addresses to other handlers", () => {
    expect(request("/api/other", "localhost")).toEqual({ handled: false });
  });
});
