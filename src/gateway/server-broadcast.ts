import { recordChatDeliver } from "../infra/events/turn-events.js";
import { markMainThreadCallback } from "../infra/main-thread-scope.js";
import { logRejectedLargePayload } from "../logging/diagnostic-payload.js";
import {
  ADMIN_SCOPE,
  APPROVALS_SCOPE,
  PAIRING_SCOPE,
  READ_SCOPE,
  WRITE_SCOPE,
} from "./method-scopes.js";
import type {
  GatewayBroadcastCounts,
  GatewayBroadcastFn,
  GatewayBroadcastOpts,
  GatewayBroadcastStateVersion,
  GatewayBroadcastToConnIdsFn,
} from "./server-broadcast-types.js";
import { DROP_IF_SLOW_BUFFERED_BYTES, MAX_BUFFERED_BYTES } from "./server-constants.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { logWs, shouldLogWs, summarizeAgentEventForWsLog } from "./ws-log.js";

// Pairing scope is for device-pairing handshakes only; chat transcript events
// require operator-level session access. Pairing-scoped and node-role clients
// must not passively receive chat-class broadcasts.
const EVENT_SCOPE_GUARDS: Record<string, string[]> = {
  agent: [READ_SCOPE],
  chat: [READ_SCOPE],
  // FORK 2026-09-29 (lifecycles.md L4b): a display-only chat row (the restart notice).
  "chat.notice": [READ_SCOPE],
  "chat.side_result": [READ_SCOPE],
  cron: [READ_SCOPE],
  health: [],
  "exec.approval.requested": [APPROVALS_SCOPE],
  "exec.approval.resolved": [APPROVALS_SCOPE],
  heartbeat: [],
  "plugin.approval.requested": [APPROVALS_SCOPE],
  "plugin.approval.resolved": [APPROVALS_SCOPE],
  presence: [],
  shutdown: [],
  tick: [],
  "talk.mode": [WRITE_SCOPE],
  "update.available": [],
  "voicewake.changed": [READ_SCOPE],
  "voicewake.routing.changed": [READ_SCOPE],
  "device.pair.requested": [PAIRING_SCOPE],
  "device.pair.resolved": [PAIRING_SCOPE],
  "node.pair.requested": [PAIRING_SCOPE],
  "node.pair.resolved": [PAIRING_SCOPE],
  "sessions.changed": [READ_SCOPE],
  "session.message": [READ_SCOPE],
  // FORK 2026-11-29 (secret keeper turn 21): the scrubber rewrote this session's transcript in place
  // (transcript-rewrite-watch.ts). It names a session and nothing else. Unlisted, it reached no client.
  "session.redacted": [READ_SCOPE],
  "session.tool": [READ_SCOPE],
  // FORK 2026-10-22: Amygdala's live events (Jev decisions, the refusal strip with its Rewind, the hook bubbles, the
  // retry pick). Unlisted, they reached no client at all, so an open page drew a refusal only after a reload. ADMIN,
  // because `amygdala2.feed` serving the same rows is unclassified and so already needs ADMIN.
  "amygdala.hook": [ADMIN_SCOPE],
  "thalamus.refusal": [ADMIN_SCOPE],
  // FORK 2026-12-20: each step of a ⏪ rerun (thalamus refusal-rerun.ts); its card holds the chat's own words.
  "thalamus.refusalRerun": [ADMIN_SCOPE],
  // FORK 2026-12-23: a login that came back. The page's login window waits for it; unlisted, it reached no client, and
  // the page asked for a code although the login had worked. ADMIN, as the methods that send it need it (auth-reload).
  "auth.profiles.updated": [ADMIN_SCOPE],
};

/** Families matched by prefix when no exact entry exists, so a new event of the family is not silently dropped. */
const EVENT_PREFIX_SCOPE_GUARDS: Array<[prefix: string, scopes: string[]]> = [
  ["amygdala2.", [ADMIN_SCOPE]],
];

// Events that node-role sessions must receive even when the event's operator
// scope would otherwise reject non-operator roles. Nodes act on these updates
// (e.g. reconfiguring wake-word triggers).
const NODE_ALLOWED_EVENTS = new Set<string>(["voicewake.changed", "voicewake.routing.changed"]);

// FORK 2026-11-29 (phone battery): status frames a node never reads. A node acts on commands and shows
// nothing, yet every event with no scope guard went to every client whatever its role. On the phone's node
// socket `health` alone was 4.3 kB every few seconds: about 0.7 kB a second for as long as a push wake
// held the link, so the radio never rested (door log: a 45 s wake received 30 to 50 kB, a 273 s one
// 230 kB). Nodes keep `tick` (the link's clock), `shutdown` and `update.available`.
const NODE_SKIPPED_OPEN_EVENTS = new Set<string>(["health", "presence", "heartbeat"]);

export type {
  GatewayBroadcastCounts,
  GatewayBroadcastFn,
  GatewayBroadcastOpts,
  GatewayBroadcastStateVersion,
  GatewayBroadcastToConnIdsFn,
} from "./server-broadcast-types.js";

function hasEventScope(client: GatewayWsClient, event: string): boolean {
  const required =
    EVENT_SCOPE_GUARDS[event] ?? EVENT_PREFIX_SCOPE_GUARDS.find(([p]) => event.startsWith(p))?.[1];
  // Plugin-defined gateway broadcast events (plugin.* namespace) are allowed
  // for operator.write and operator.admin scopes. Explicit plugin.* entries
  // in EVENT_SCOPE_GUARDS take precedence (e.g., plugin.approval.*).
  if (!required && event.startsWith("plugin.")) {
    const role = client.connect.role ?? "operator";
    if (role !== "operator") {
      return false;
    }
    const scopes = Array.isArray(client.connect.scopes) ? client.connect.scopes : [];
    return scopes.includes(WRITE_SCOPE) || scopes.includes(ADMIN_SCOPE);
  }
  if (!required) {
    return false;
  }
  if (required.length === 0) {
    return !(NODE_SKIPPED_OPEN_EVENTS.has(event) && client.connect.role === "node");
  }
  const role = client.connect.role ?? "operator";
  if (role !== "operator") {
    return role === "node" && NODE_ALLOWED_EVENTS.has(event);
  }
  const scopes = Array.isArray(client.connect.scopes) ? client.connect.scopes : [];
  if (scopes.includes(ADMIN_SCOPE)) {
    return true;
  }
  if (required.includes(READ_SCOPE)) {
    return scopes.includes(READ_SCOPE) || scopes.includes(WRITE_SCOPE);
  }
  return required.some((scope) => scopes.includes(scope));
}

function zeroBroadcastCounts(): GatewayBroadcastCounts {
  return { attempted: 0, sent: 0, scopeSkipped: 0, droppedSlow: 0, sendThrew: 0 };
}

type ChatDeliverPayload = {
  state?: unknown;
  sessionKey?: unknown;
  runId?: unknown;
  message?: { content?: unknown } | null;
};

function chatFinalTextLen(payload: ChatDeliverPayload): number {
  const content = payload.message?.content;
  if (typeof content === "string") {
    return content.length;
  }
  if (!Array.isArray(content)) {
    return 0;
  }
  let len = 0;
  for (const part of content) {
    const text = (part as { text?: unknown } | null)?.text;
    if (typeof text === "string") {
      len += text.length;
    }
  }
  return len;
}

function chatDeliverField(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "unknown";
}

/**
 * FORK 2026-08-26 (chat-deliver): deliberately NOT behind `shouldLogWs()`.
 *
 * `sent=0` for a chat final on a session whose tab is open is the real "the
 * answer was routed to zero sockets" condition, and until now it left no trace
 * anywhere. The only nearby number, `routedFinalCount` in
 * auto-reply/reply/dispatch-from-config.ts, counts cross-channel re-routes and
 * reads 0 on every webchat turn by construction — four bug-log entries read it
 * as "the router found no live sink" and chased the wrong layer. A diagnostic you
 * have to enable in advance cannot catch an incident you only notice afterwards,
 * so this line always prints. It fires on chat FINALS only — at most one line per
 * completed turn — so it cannot flood the log.
 *
 * The same counts are also the `chat.deliver` row (TINKER_UI_DESIGN_BIBLE/logging.md §4.6), so
 * "did every final reach every client" is a query over days, not a grep. The line stays
 * byte-identical (logging.md L5); the row carries the text LENGTH, never the text.
 */
function logChatDelivery(event: string, payload: unknown, counts: GatewayBroadcastCounts): void {
  if (event !== "chat" || !payload || typeof payload !== "object") {
    return;
  }
  const chat = payload as ChatDeliverPayload;
  if (chat.state !== "final") {
    return;
  }
  const textLen = chatFinalTextLen(chat);
  console.log(
    `[chat-deliver] sessionKey=${chatDeliverField(chat.sessionKey)} runId=${chatDeliverField(chat.runId)} attempted=${counts.attempted} sent=${counts.sent} scopeSkipped=${counts.scopeSkipped} droppedSlow=${counts.droppedSlow} sendThrew=${counts.sendThrew} textLen=${textLen}`,
  );
  recordChatDeliver(chat.sessionKey, counts, textLen);
}

/** ` stream=… state=… sessionKey=… runId=…` for the fields a frame's payload has, else "". */
function describeSlowCloseFrame(payload: unknown): string {
  if (!payload || typeof payload !== "object") {
    return "";
  }
  const p = payload as Record<string, unknown>;
  let out = "";
  for (const key of ["stream", "state", "sessionKey", "runId"]) {
    const value = p[key];
    if (typeof value === "string" && value.length > 0) {
      out += ` ${key}=${value}`;
    }
  }
  return out;
}

export function createGatewayBroadcaster(params: { clients: Set<GatewayWsClient> }) {
  const clientSeq = new WeakMap<GatewayWsClient, number>();
  const reportedSlowPayloadClients = new WeakSet<GatewayWsClient>();
  const slowClosedClients = new WeakSet<GatewayWsClient>();

  const broadcastInternal = (
    event: string,
    payload: unknown,
    opts?: GatewayBroadcastOpts,
    targetConnIds?: ReadonlySet<string>,
  ): GatewayBroadcastCounts => {
    const counts = zeroBroadcastCounts();
    if (params.clients.size === 0) {
      // Zeroed counters, never `undefined`: "nobody was connected" is the single
      // most interesting delivery outcome there is, so it has to be reportable.
      logChatDelivery(event, payload, counts);
      return counts;
    }
    const isTargeted = Boolean(targetConnIds);
    if (shouldLogWs()) {
      const logMeta: Record<string, unknown> = {
        event,
        seq: isTargeted ? "targeted" : "per-client",
        clients: params.clients.size,
        targets: targetConnIds ? targetConnIds.size : undefined,
        dropIfSlow: opts?.dropIfSlow,
        presenceVersion: opts?.stateVersion?.presence,
        healthVersion: opts?.stateVersion?.health,
      };
      if (event === "agent") {
        Object.assign(logMeta, summarizeAgentEventForWsLog(payload));
      }
      logWs("out", "event", logMeta);
    }
    // FORK 2026-12-08 (R6): the frame is serialized once for every recipient. Only `seq` differs
    // between clients, so the frame is cut around it: `head` + `,"seq":N` + `tail` is byte for byte
    // what JSON.stringify({ type, event, payload, seq, stateVersion }) wrote per client before (the
    // same key order, the same omitted `undefined` fields). Built at the first send, so an event that
    // reaches nobody is never serialized. A payload that cannot be serialized throws at each send,
    // as before, and lands in `sendThrew`.
    let frameHead: string | undefined;
    let frameTail = "";
    const frameFor = (seq: number | undefined): string => {
      if (frameHead === undefined) {
        const payloadJson = JSON.stringify(payload) as string | undefined;
        const stateVersionJson =
          opts?.stateVersion === undefined
            ? undefined
            : (JSON.stringify(opts.stateVersion) as string | undefined);
        frameTail =
          (stateVersionJson === undefined ? "" : `,"stateVersion":${stateVersionJson}`) + "}";
        frameHead =
          `{"type":"event","event":${JSON.stringify(event)}` +
          (payloadJson === undefined ? "" : `,"payload":${payloadJson}`);
      }
      return seq === undefined ? frameHead + frameTail : `${frameHead},"seq":${seq}${frameTail}`;
    };
    for (const c of params.clients) {
      if (targetConnIds && !targetConnIds.has(c.connId)) {
        continue;
      }
      counts.attempted += 1;
      if (!hasEventScope(c, event)) {
        counts.scopeSkipped += 1;
        continue;
      }
      const nextSeq = (clientSeq.get(c) ?? 0) + 1;
      // FORK 2026-11-04 — two limits. A droppable frame that a later frame makes whole again
      // (`supersededByNext`: a delta holding the whole text so far) is dropped above
      // DROP_IF_SLOW_BUFFERED_BYTES. With one limit, those queued up to it and the next frame that
      // had to arrive (a final) closed the socket and was lost with it. Every other frame keeps
      // MAX_BUFFERED_BYTES, as before: nothing sends a tool row, a rail row or an approval again, so
      // a droppable one is dropped only there, and a frame that must arrive closes the socket there.
      const buffered = c.socket.bufferedAmount;
      const limitBytes =
        opts?.dropIfSlow && opts.supersededByNext
          ? DROP_IF_SLOW_BUFFERED_BYTES
          : MAX_BUFFERED_BYTES;
      const slow = buffered > limitBytes;
      if (buffered <= DROP_IF_SLOW_BUFFERED_BYTES) {
        reportedSlowPayloadClients.delete(c);
      } else if (slow && !reportedSlowPayloadClients.has(c)) {
        reportedSlowPayloadClients.add(c);
        logRejectedLargePayload({
          surface: "gateway.ws.outbound_buffer",
          bytes: buffered,
          limitBytes,
          reason: opts?.dropIfSlow ? "ws_send_buffer_drop" : "ws_send_buffer_close",
        });
      }
      if (slow && opts?.dropIfSlow) {
        // Behaviour unchanged: the dropped frame still consumes this client's
        // sequence number. It is now RECORDED instead of vanishing.
        if (!isTargeted) {
          clientSeq.set(c, nextSeq);
        }
        counts.droppedSlow += 1;
        continue;
      }
      if (slow) {
        // FORK 2026-11-04 — said once per socket: which connection, how full, and the frame that
        // tipped it. Every later frame until the socket is gone lands in `attempted` only.
        if (!slowClosedClients.has(c)) {
          slowClosedClients.add(c);
          console.log(
            `[ws-slow-close] connId=${c.connId} bufferedAmount=${buffered} limit=${MAX_BUFFERED_BYTES} event=${event}${describeSlowCloseFrame(payload)}`,
          );
        }
        try {
          c.socket.close(1008, "slow consumer");
        } catch {
          /* ignore */
        }
        continue;
      }
      try {
        const eventSeq = isTargeted ? undefined : nextSeq;
        if (!isTargeted) {
          clientSeq.set(c, nextSeq);
        }
        c.socket.send(frameFor(eventSeq));
        counts.sent += 1;
      } catch {
        // FORK 2026-08-26 (chat-deliver): this was a bare ignore-catch. A send
        // that throws is precisely the failure the delivery investigation could
        // not see; count it instead of discarding it.
        counts.sendThrew += 1;
      }
    }
    logChatDelivery(event, payload, counts);
    return counts;
  };

  // Deliberately NOT annotated `GatewayBroadcastFn`: that alias returns
  // `GatewayBroadcastCounts | void` so it can still accept the void-returning
  // relays elsewhere in the gateway, and annotating with it would erase the
  // counters right where they are produced. This stays exactly
  // `=> GatewayBroadcastCounts`, and remains assignable to `GatewayBroadcastFn`
  // for every consumer that takes one.
  // FORK 2026-11-28: each broadcast's synchronous part (serialize once, send to every client) is
  // timed for the stall watchdog like an RPC (main-thread-scope.ts).
  const timedBroadcast = markMainThreadCallback("event", "ws broadcast", broadcastInternal);
  const broadcast = (
    event: string,
    payload: unknown,
    opts?: GatewayBroadcastOpts,
  ): GatewayBroadcastCounts => timedBroadcast(event, payload, opts);

  const broadcastToConnIds: GatewayBroadcastToConnIdsFn = (event, payload, connIds, opts) => {
    if (connIds.size === 0) {
      return;
    }
    timedBroadcast(event, payload, opts, connIds);
  };

  return { broadcast, broadcastToConnIds };
}
