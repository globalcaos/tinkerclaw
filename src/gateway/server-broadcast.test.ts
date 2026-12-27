import { describe, expect, it, vi } from "vitest";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { DROP_IF_SLOW_BUFFERED_BYTES, MAX_BUFFERED_BYTES } from "./server-constants.js";
import type { GatewayWsClient } from "./server/ws-types.js";

type TestSocket = {
  bufferedAmount: number;
  send: (payload: string) => void;
  close: (code: number, reason: string) => void;
};

type RecordingSocket = TestSocket & { frames: Array<{ event: string; seq?: number }> };

function makeRecordingSocket(): RecordingSocket {
  const socket: RecordingSocket = {
    bufferedAmount: 0,
    frames: [],
    send: (payload: string) => {
      socket.frames.push(JSON.parse(payload) as { event: string; seq?: number });
    },
    close: vi.fn(),
  };
  return socket;
}

function makeReadClient(connId: string, socket: TestSocket): GatewayWsClient {
  return {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role: "operator", scopes: ["operator.read"] } as GatewayWsClient["connect"],
    connId,
    usesSharedGatewayAuth: false,
  };
}

describe("gateway broadcaster", () => {
  it("filters approval and pairing events by scope", () => {
    const approvalsSocket: TestSocket = {
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    };
    const pairingSocket: TestSocket = {
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    };
    const readSocket: TestSocket = {
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    };

    const clients = new Set<GatewayWsClient>([
      {
        socket: approvalsSocket as unknown as GatewayWsClient["socket"],
        connect: { role: "operator", scopes: ["operator.approvals"] } as GatewayWsClient["connect"],
        connId: "c-approvals",
      },
      {
        socket: pairingSocket as unknown as GatewayWsClient["socket"],
        connect: { role: "operator", scopes: ["operator.pairing"] } as GatewayWsClient["connect"],
        connId: "c-pairing",
      },
      {
        socket: readSocket as unknown as GatewayWsClient["socket"],
        connect: { role: "operator", scopes: ["operator.read"] } as GatewayWsClient["connect"],
        connId: "c-read",
      },
    ]);

    const { broadcast } = createGatewayBroadcaster({ clients });

    broadcast("exec.approval.requested", { id: "1" });
    broadcast("device.pair.requested", { requestId: "r1" });

    expect(approvalsSocket.send).toHaveBeenCalledTimes(1);
    expect(pairingSocket.send).toHaveBeenCalledTimes(1);
    expect(readSocket.send).toHaveBeenCalledTimes(0);
  });

  // 2026-11-29 (phone battery): a node acts on commands and shows nothing. The phone's node socket still got the
  // status frames meant for pages (`health` alone: 4.3 kB every few seconds), so a phone held awake for one command
  // received about 0.7 kB a second it never read.
  it("does not send a node the status frames meant for pages; its clock, shutdown and wake-word updates still arrive", () => {
    const nodeSocket = makeRecordingSocket();
    const pageSocket = makeRecordingSocket();
    const clients = new Set<GatewayWsClient>([
      {
        socket: nodeSocket as unknown as GatewayWsClient["socket"],
        connect: { role: "node", scopes: [] } as unknown as GatewayWsClient["connect"],
        connId: "c-node",
        usesSharedGatewayAuth: false,
      },
      makeReadClient("c-page", pageSocket),
    ]);
    const { broadcast } = createGatewayBroadcaster({ clients });

    const events = [
      "health",
      "presence",
      "heartbeat",
      "tick",
      "shutdown",
      "update.available",
      "voicewake.changed",
    ];
    const counts = events.map((event) => broadcast(event, {}));

    expect(pageSocket.frames.map((f) => f.event)).toEqual(events);
    expect(nodeSocket.frames.map((f) => f.event)).toEqual([
      "tick",
      "shutdown",
      "update.available",
      "voicewake.changed",
    ]);
    // A frame held back is counted, and the node's own sequence has no hole.
    expect(counts.slice(0, 3).map((c) => c?.scopeSkipped)).toEqual([1, 1, 1]);
    expect(nodeSocket.frames.map((f) => f.seq)).toEqual([1, 2, 3, 4]);
  });

  // 2026-10-22: every amygdala2.* event fell through the scope gate, so an open page never drew a refusal's Rewind live.
  it("sends Amygdala's live events to an admin page, not to a read-only client; unknown events still go nowhere", () => {
    const admin = makeRecordingSocket();
    const read = makeRecordingSocket();
    const clients = new Set<GatewayWsClient>([
      {
        ...makeReadClient("c-admin", admin),
        connect: { role: "operator", scopes: ["operator.admin"] } as GatewayWsClient["connect"],
      },
      makeReadClient("c-read", read),
    ]);
    const { broadcast } = createGatewayBroadcaster({ clients });

    broadcast("amygdala2.intervention", { id: "iv" });
    broadcast("amygdala2.decision", { id: "d" });
    broadcast("amygdala.hook", { id: "h" });
    broadcast("thalamus.refusal", { turnId: "t" });
    broadcast("not.a.known.event", {});

    expect(admin.frames.map((f) => f.event)).toEqual([
      "amygdala2.intervention",
      "amygdala2.decision",
      "amygdala.hook",
      "thalamus.refusal",
    ]);
    expect(read.frames).toEqual([]);
  });

  // The tests of the login window hand the event to its listeners themselves, those of the plugin pass a stand-in for the
  // broadcaster: neither saw that no page ever got it.
  it("tells an admin page that a login came back, and no other client", () => {
    const admin = makeRecordingSocket();
    const read = makeRecordingSocket();
    const node = makeRecordingSocket();
    const { broadcast } = createGatewayBroadcaster({
      clients: new Set<GatewayWsClient>([
        {
          ...makeReadClient("c-admin", admin),
          connect: { role: "operator", scopes: ["operator.admin"] } as GatewayWsClient["connect"],
        },
        makeReadClient("c-read", read),
        {
          ...makeReadClient("c-node", node),
          connect: { role: "node", scopes: [] } as unknown as GatewayWsClient["connect"],
        },
      ]),
    });

    broadcast("auth.profiles.updated", { source: "oauth-reauth", profileId: "anthropic:work" });
    broadcast("auth.profiles.updated", { source: "file-watcher", clearAll: true });

    expect(admin.frames.map((f) => f.event)).toEqual([
      "auth.profiles.updated",
      "auth.profiles.updated",
    ]);
    expect(read.frames).toEqual([]);
    expect(node.frames).toEqual([]);
  });

  // FORK 2026-08-26 (chat-deliver): the broadcaster used to return nothing and
  // swallow send failures, so "this chat final reached zero sockets" looked
  // exactly like a healthy delivery. These pin the counters that replaced it.
  // `heartbeat` is the carrier for the pure counter cases because its scope guard
  // is `[]` (server-broadcast.ts), so scopeSkipped noise cannot creep in.
  it("reports one send per delivered socket", () => {
    const first = makeRecordingSocket();
    const second = makeRecordingSocket();
    const clients = new Set<GatewayWsClient>([
      makeReadClient("c-first", first),
      makeReadClient("c-second", second),
    ]);

    const { broadcast } = createGatewayBroadcaster({ clients });

    expect(broadcast("heartbeat", { ts: 1 })).toEqual({
      attempted: 2,
      sent: 2,
      scopeSkipped: 0,
      droppedSlow: 0,
      sendThrew: 0,
    });
    expect(first.frames).toHaveLength(1);
    expect(second.frames).toHaveLength(1);
  });

  it("counts a throwing send instead of swallowing it", () => {
    const broken = makeRecordingSocket();
    broken.send = () => {
      throw new Error("socket already closed");
    };
    const healthy = makeRecordingSocket();
    const clients = new Set<GatewayWsClient>([
      makeReadClient("c-broken", broken),
      makeReadClient("c-healthy", healthy),
    ]);

    const { broadcast } = createGatewayBroadcaster({ clients });

    expect(broadcast("heartbeat", { ts: 1 })).toEqual({
      attempted: 2,
      sent: 1,
      scopeSkipped: 0,
      droppedSlow: 0,
      sendThrew: 1,
    });
    expect(healthy.frames).toHaveLength(1);
  });

  it("counts a dropIfSlow drop and still advances that client's seq", () => {
    const slow = makeRecordingSocket();
    slow.bufferedAmount = MAX_BUFFERED_BYTES + 1;
    const clients = new Set<GatewayWsClient>([makeReadClient("c-slow", slow)]);

    const { broadcast } = createGatewayBroadcaster({ clients });

    expect(broadcast("heartbeat", { ts: 1 }, { dropIfSlow: true })).toEqual({
      attempted: 1,
      sent: 0,
      scopeSkipped: 0,
      droppedSlow: 1,
      sendThrew: 0,
    });
    expect(slow.frames).toEqual([]);

    // The dropped frame still consumed seq 1, so the next frame this client
    // actually receives must be seq 2 — the behaviour droppedSlow now records.
    slow.bufferedAmount = 0;
    expect(broadcast("heartbeat", { ts: 2 }).sent).toBe(1);
    expect(slow.frames.map((frame) => frame.seq)).toEqual([2]);
  });

  it("counts an out-of-scope client as scopeSkipped", () => {
    const pairing = makeRecordingSocket();
    const reader = makeRecordingSocket();
    const clients = new Set<GatewayWsClient>([
      {
        socket: pairing as unknown as GatewayWsClient["socket"],
        connect: { role: "operator", scopes: ["operator.pairing"] } as GatewayWsClient["connect"],
        connId: "c-pairing",
        usesSharedGatewayAuth: false,
      },
      makeReadClient("c-read", reader),
    ]);

    const { broadcast } = createGatewayBroadcaster({ clients });

    expect(broadcast("chat", { sessionKey: "agent:main:main", message: "secret" })).toEqual({
      attempted: 2,
      sent: 1,
      scopeSkipped: 1,
      droppedSlow: 0,
      sendThrew: 0,
    });
  });

  it("returns zeroed counters — not undefined — for an empty client set", () => {
    const { broadcast } = createGatewayBroadcaster({ clients: new Set<GatewayWsClient>() });

    expect(
      broadcast("chat", {
        runId: "run-1",
        sessionKey: "agent:main:main",
        state: "final",
        message: { role: "assistant", content: [{ type: "text", text: "nobody home" }] },
      }),
    ).toEqual({
      attempted: 0,
      sent: 0,
      scopeSkipped: 0,
      droppedSlow: 0,
      sendThrew: 0,
    });
  });

  it("always logs a [chat-deliver] line for a chat final, whatever the ws log flag says", () => {
    const socket = makeRecordingSocket();
    const clients = new Set<GatewayWsClient>([makeReadClient("c-read", socket)]);
    const { broadcast } = createGatewayBroadcaster({ clients });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      broadcast("chat", {
        runId: "run-1",
        sessionKey: "agent:main:main",
        state: "final",
        message: { role: "assistant", content: [{ type: "text", text: "12345" }] },
      });
      // A non-final chat event stays silent: at most one line per completed turn.
      broadcast("chat", { runId: "run-1", sessionKey: "agent:main:main", state: "delta" });

      expect(
        log.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.startsWith("[chat-deliver] ")),
      ).toEqual([
        "[chat-deliver] sessionKey=agent:main:main runId=run-1 attempted=1 sent=1 scopeSkipped=0 droppedSlow=0 sendThrew=0 textLen=5",
      ]);
    } finally {
      log.mockRestore();
    }
  });
});

// FORK 2026-11-04 — a droppable frame the next one makes whole again has its own, lower limit, so
// those frames can no longer fill a stalled client's queue up to the close limit and take the next
// must-arrive frame down with it. Every other droppable frame keeps the close limit.
describe("gateway broadcaster — slow clients", () => {
  it("drops a superseded delta above DROP_IF_SLOW_BUFFERED_BYTES and still sends a final", () => {
    const stalled = makeRecordingSocket();
    stalled.bufferedAmount = DROP_IF_SLOW_BUFFERED_BYTES + 1;
    const clients = new Set<GatewayWsClient>([makeReadClient("c-stalled", stalled)]);
    const { broadcast } = createGatewayBroadcaster({ clients });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const delta = broadcast(
        "chat",
        { runId: "run-1", sessionKey: "agent:main:main", state: "delta" },
        { dropIfSlow: true, supersededByNext: true },
      );
      expect(delta.droppedSlow).toBe(1);
      expect(delta.sent).toBe(0);

      const final = broadcast("chat", {
        runId: "run-1",
        sessionKey: "agent:main:main",
        state: "final",
        message: { role: "assistant", content: [{ type: "text", text: "whole reply" }] },
      });
      expect(final.sent).toBe(1);
      expect(stalled.close).not.toHaveBeenCalled();
      expect(stalled.frames.map((f) => f.event)).toEqual(["chat"]);
    } finally {
      log.mockRestore();
    }
  });

  it("queues a droppable frame no later frame repeats until MAX_BUFFERED_BYTES", () => {
    const stalled = makeRecordingSocket();
    stalled.bufferedAmount = DROP_IF_SLOW_BUFFERED_BYTES + 1;
    const clients = new Set<GatewayWsClient>([makeReadClient("c-stalled", stalled)]);
    const { broadcast } = createGatewayBroadcaster({ clients });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const sessionKey = "agent:main:main";

    try {
      // Between the two limits a tool row is still queued while the delta next to it is dropped.
      expect(
        broadcast(
          "session.tool",
          { runId: "run-1", sessionKey, stream: "tool", data: { phase: "start" } },
          { dropIfSlow: true },
        ),
      ).toMatchObject({ sent: 1, droppedSlow: 0 });
      expect(
        broadcast(
          "chat",
          { runId: "run-1", sessionKey, state: "delta" },
          { dropIfSlow: true, supersededByNext: true },
        ),
      ).toMatchObject({ sent: 0, droppedSlow: 1 });
      // `supersededByNext` alone does not make a frame droppable.
      expect(
        broadcast(
          "agent",
          { runId: "run-1", sessionKey, stream: "lifecycle" },
          { supersededByNext: true },
        ),
      ).toMatchObject({ sent: 1, droppedSlow: 0 });

      // Past the close limit the droppable frame is dropped and the socket stays open, as before.
      stalled.bufferedAmount = MAX_BUFFERED_BYTES + 1;
      expect(
        broadcast("sessions.changed", { sessionKey, phase: "end" }, { dropIfSlow: true }),
      ).toMatchObject({ sent: 0, droppedSlow: 1 });
      expect(stalled.close).not.toHaveBeenCalled();
      expect(stalled.frames.map((f) => f.event)).toEqual(["session.tool", "agent"]);
    } finally {
      log.mockRestore();
    }
  });

  it("closes a client past MAX_BUFFERED_BYTES and says which one, once", () => {
    const stalled = makeRecordingSocket();
    stalled.bufferedAmount = MAX_BUFFERED_BYTES + 1;
    const clients = new Set<GatewayWsClient>([makeReadClient("c-stalled", stalled)]);
    const { broadcast } = createGatewayBroadcaster({ clients });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const payload = {
        runId: "run-1",
        sessionKey: "agent:main:main",
        state: "final",
        message: { role: "assistant", content: [{ type: "text", text: "12345" }] },
      };
      expect(broadcast("chat", payload)).toEqual({
        attempted: 1,
        sent: 0,
        scopeSkipped: 0,
        droppedSlow: 0,
        sendThrew: 0,
      });
      broadcast("chat", payload);
      expect(stalled.close).toHaveBeenCalledWith(1008, "slow consumer");

      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(lines.filter((line) => line.startsWith("[ws-slow-close] "))).toEqual([
        `[ws-slow-close] connId=c-stalled bufferedAmount=${MAX_BUFFERED_BYTES + 1} limit=${MAX_BUFFERED_BYTES} event=chat state=final sessionKey=agent:main:main runId=run-1`,
      ]);
      // The existing delivery line keeps its exact format.
      expect(lines.find((line) => line.startsWith("[chat-deliver] "))).toBe(
        "[chat-deliver] sessionKey=agent:main:main runId=run-1 attempted=1 sent=0 scopeSkipped=0 droppedSlow=0 sendThrew=0 textLen=5",
      );
    } finally {
      log.mockRestore();
    }
  });
});

// FORK 2026-12-08 (offload v2, lane R6): every frame is serialized once for all its recipients.
type RawSocket = TestSocket & { raw: string[] };

function makeRawSocket(): RawSocket {
  const socket: RawSocket = {
    bufferedAmount: 0,
    raw: [],
    send: (payload: string) => {
      socket.raw.push(payload);
    },
    close: vi.fn(),
  };
  return socket;
}

function makeScopedClient(
  connId: string,
  socket: TestSocket,
  scopes: string[] = ["operator.admin"],
): GatewayWsClient {
  return {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: { role: "operator", scopes } as GatewayWsClient["connect"],
    connId,
    usesSharedGatewayAuth: false,
  };
}

const OTHER = "agent:main:tinker:other";

describe("gateway broadcaster — one serialization per frame", () => {
  it("writes each client the bytes JSON.stringify wrote per client before", () => {
    const first = makeRawSocket();
    const second = makeRawSocket();
    const clients = new Set<GatewayWsClient>([
      makeScopedClient("c1", first),
      makeScopedClient("c2", second),
    ]);
    const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({ clients });
    const legacy = (event: string, payload: unknown, seq?: number, stateVersion?: unknown) =>
      JSON.stringify({ type: "event", event, payload, seq, stateVersion });

    const agentPayload = {
      runId: "r1",
      skipped: undefined,
      fn: () => 1,
      nested: { list: [1, "x y", null], text: 'é "quoted" \\ back' },
    };
    broadcast("agent", agentPayload, { stateVersion: { presence: 3, health: undefined } });
    broadcast("heartbeat", undefined);
    broadcast(
      "presence",
      { presence: [] },
      { dropIfSlow: true, stateVersion: { presence: 2, health: 5 } },
    );
    broadcastToConnIds("chat", { sessionKey: OTHER, text: "only c1" }, new Set(["c1"]));

    const expectedForBoth = [
      legacy("agent", agentPayload, 1, { presence: 3, health: undefined }),
      legacy("heartbeat", undefined, 2),
      legacy("presence", { presence: [] }, 3, { presence: 2, health: 5 }),
    ];
    expect(first.raw).toEqual([
      ...expectedForBoth,
      legacy("chat", { sessionKey: OTHER, text: "only c1" }),
    ]);
    expect(second.raw).toEqual(expectedForBoth);
  });

  it("serializes a payload once for all its recipients, and never when nobody receives it", () => {
    const pages = Array.from({ length: 5 }, () => makeRawSocket());
    const clients = new Set<GatewayWsClient>(
      pages.map((socket, i) => makeScopedClient(`c-page-${i}`, socket)),
    );
    // A pairing-only client is out of scope for chat events, so nobody receives this one.
    const pairingOnly = new Set<GatewayWsClient>([
      makeScopedClient("c-pairing", makeRawSocket(), ["operator.pairing"]),
    ]);
    const { broadcast } = createGatewayBroadcaster({ clients });
    const { broadcast: broadcastToPairing } = createGatewayBroadcaster({ clients: pairingOnly });
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      const payload = { runId: "r1", sessionKey: OTHER, stream: "assistant", data: { text: "x" } };
      broadcast("agent", payload);
      const nobody = { runId: "r2", sessionKey: OTHER, state: "delta" };
      broadcastToPairing("chat", nobody);

      expect(stringify.mock.calls.filter((call) => call[0] === payload)).toHaveLength(1);
      expect(stringify.mock.calls.filter((call) => call[0] === nobody)).toHaveLength(0);
    } finally {
      stringify.mockRestore();
    }
    for (const socket of pages) {
      expect(socket.raw).toHaveLength(1);
    }
  });
});

describe("gateway broadcaster — counts for 10 watchers and 2 pages", () => {
  type CountingSocket = TestSocket & { frames: number; bytes: number };
  const makeCountingSocket = (): CountingSocket => {
    const socket: CountingSocket = {
      bufferedAmount: 0,
      frames: 0,
      bytes: 0,
      send: (payload: string) => {
        socket.frames += 1;
        socket.bytes += Buffer.byteLength(payload);
      },
      close: vi.fn(),
    };
    return socket;
  };
  const SESSIONS = Array.from({ length: 12 }, (_, i) => `agent:main:tinker:s${i}`);
  const TEXT = "word ".repeat(40);
  const PRESENCE = Array.from({ length: 40 }, (_, i) => ({
    host: `script-${i}`,
    version: "0.1",
    platform: "cli",
    mode: "webchat",
    roles: ["operator"],
    scopes: ["operator.admin"],
    instanceId: `conn-${i}`,
    reason: "disconnect",
    ts: 1_700_000_000_000 + i,
    text: `Node: script-${i} · mode webchat`,
  }));

  it("sends 12 frames per event and serializes each payload once (the code before: once per frame)", () => {
    const sockets = Array.from({ length: 12 }, () => makeCountingSocket());
    const clients = new Set<GatewayWsClient>(
      sockets.map((socket, i) => makeScopedClient(`c-${i}`, socket)),
    );
    const { broadcast } = createGatewayBroadcaster({ clients });
    const measure = (kind: string, emit: (n: number) => object, count: number) => {
      const before = sockets.map((s) => [s.frames, s.bytes]);
      const payloads = new WeakSet<object>();
      const stringify = vi.spyOn(JSON, "stringify");
      let payloadJson = 0;
      try {
        for (let n = 0; n < count; n += 1) {
          const payload = emit(n);
          payloads.add(payload);
          broadcast(kind, payload, { dropIfSlow: true });
        }
        payloadJson = stringify.mock.calls.filter(
          (call) => typeof call[0] === "object" && call[0] !== null && payloads.has(call[0]),
        ).length;
      } finally {
        stringify.mockRestore();
      }
      const frames = sockets.reduce((sum, s, i) => sum + s.frames - before[i][0], 0);
      const bytes = sockets.reduce((sum, s, i) => sum + s.bytes - before[i][1], 0);
      console.log(
        `R6COUNT kind=${kind} events=${count} frames=${frames} bytes=${bytes} payloadJsonBefore=${frames} payloadJsonAfter=${payloadJson}`,
      );
      return { frames, payloadJson };
    };

    const agent = measure(
      "agent",
      (n) => ({
        runId: `run-${n % 12}`,
        seq: n,
        stream: "assistant",
        ts: 1_700_000_000_000 + n,
        sessionKey: SESSIONS[n % 12],
        data: { text: TEXT, delta: "word " },
      }),
      1000,
    );
    const presence = measure("presence", () => ({ presence: PRESENCE }), 100);

    expect(agent).toEqual({ frames: 12_000, payloadJson: 1_000 });
    expect(presence).toEqual({ frames: 1_200, payloadJson: 100 });
  });
});
