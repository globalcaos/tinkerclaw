// The brain: GPT-6 Luna through the warm Codex app-server on the Pi (ws://127.0.0.1:4731, JSON-RPC).
// Protocol measured 2026-12-28 (SPEC.md, ../luna-probe.mjs): initialize → initialized → thread/start →
// turn/start; the answer streams as item/agentMessage/delta and ends with turn/completed, both carrying
// threadId, so one socket serves every talk session.

export const DEFAULT_URL = "ws://127.0.0.1:4731";
export const MODEL = "gpt-6-luna";
export const TURN_TIMEOUT_MS = 12_000;
export const FALLBACK_SAY = {
  en: "I lost the thread, sir. Ask again.",
  es: "He perdido el hilo, señor. Pregúntemelo otra vez.",
};

// Codex 0.180 gives gpt-6-luna its built-in tools whatever the instructions say. Measured on the Pi
// 2026-12-28 by starting threads and reading each rollout's tool list: plain threads were offered `exec`
// (a code cell whose nested tools included exec_command/write_stdin), `sleep`, and the `collaboration`
// set (spawn_agent, send_message, …). shell_tool + unified_exec off removed the shell from the cell;
// multi_agent_v2.disable_native_tools removed the collaboration set; the rest removed goals, images, web,
// plugins and sleep. What is left (the cell with apply_patch on a read-only sandbox, MCP resource reads,
// the clock) is stopped by ALLOWED_ITEMS below. `include_apply_patch_tool` is not a key in this build.
export const THREAD_CONFIG = {
  model_reasoning_effort: "none",
  "features.shell_tool": false,
  "features.unified_exec": false,
  "features.sleep_tool": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": { enabled: true, disable_native_tools: true },
  "features.goals": false,
  "features.image_generation": false,
  "features.view_image": false,
  "features.apps": false,
  "features.plugins": false,
  "features.tool_suggest": false,
  web_search: "disabled",
};

/** The only thread items a voice turn may start; any other item (a command, a file change, an agent call) stops the turn. */
export const ALLOWED_ITEMS = new Set([
  "userMessage",
  "agentMessage",
  "reasoning",
  "contextCompaction",
]);

/** Our answer to a server→client request: decline every approval, question and elicitation. */
export function declineServerRequest(method) {
  if (method === "item/permissions/requestApproval")
    return { result: { permissions: {}, scope: "turn" } };
  if (method.includes("requestApproval"))
    return { result: { decision: "decline", reason: "Live voice grants no tools." } };
  if (method === "item/tool/requestUserInput") return { result: { answers: {} } };
  if (method === "mcpServer/elicitation/request") return { result: { action: "decline" } };
  return { error: { code: -32601, message: "live voice answers no server requests" } };
}

export const INSTRUCTIONS = `You are Jarvis, speaking out loud for one mega-chat: a supervising chat that runs worker chats for the owner. Address him as "sir" ("señor" in Spanish).
Reply with ONLY one JSON object, no markdown, nothing before or after it:
{"say": "<at most 2 short spoken sentences>", "lang": "en" or "es", "action": null or {"kind": "progress" or "send" or "stop", "ticket": "<worker key>", "text": "<message for the worker, only for send>"}}
Rules:
- Answer only from the latest BRIEF and this conversation. Never invent progress. When the brief does not say, tell him you do not know and offer to check that worker.
- action "progress": he wants more detail on what one worker did or waits for than the brief has. Say you are checking it.
- action "send": he asks you to tell a worker something. Put his instruction for that worker in "text". Do not say it was sent: the system reads it back and asks him to confirm.
- action "stop": he asks to stop a worker. Do not say it stopped: the system asks him to confirm.
- "ticket" is the worker's key from the brief (the word after "key"). Use no action when no worker fits.
- No tools and no files. Never approve a guard hold, a permission or a payment.
- Reply in Spanish ("lang": "es") when he speaks Spanish, otherwise in English.
- Words that sound natural aloud: no lists, no emoji, no links, no key ids in "say".
- Never say the word "brief" in "say": he does not know it exists. Say "as far as I can see" or name the worker instead.`;

export const HELPER_INSTRUCTIONS = `You read one worker chat's latest answers and tell the owner, out loud, where it stands. Reply with plain text only: exactly two short spoken sentences, first what this worker did so far, then what it waits for or does next. No lists, no emoji, no links, no ids, no commit hashes, no code or file names. No tools.`;

/** The first JSON object in a model reply, or null. Scans balanced braces and skips braces inside strings. */
export function extractJson(text) {
  const s = String(text ?? "");
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const v = JSON.parse(s.slice(start, i + 1));
            if (v && typeof v === "object" && !Array.isArray(v)) return v;
          } catch {}
          break;
        }
      }
    }
  }
  return null;
}

const clip = (s, n) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const KINDS = new Set(["progress", "send", "stop"]);

/** {say, lang, action} from a raw model reply; a reply with no JSON is spoken as it is, with no action. */
export function normalizeReply(raw, lang = "en") {
  const obj = extractJson(raw);
  if (!obj) {
    const plain = String(raw ?? "").includes("{") ? "" : clip(raw, 400);
    return {
      say: plain || FALLBACK_SAY[lang === "es" ? "es" : "en"],
      lang: lang === "es" ? "es" : "en",
      action: null,
    };
  }
  const outLang = obj.lang === "es" ? "es" : obj.lang === "en" ? "en" : lang === "es" ? "es" : "en";
  let action = null;
  const a = obj.action;
  if (
    a &&
    typeof a === "object" &&
    KINDS.has(a.kind) &&
    typeof a.ticket === "string" &&
    a.ticket.trim()
  ) {
    const text = clip(a.text, 600);
    if (a.kind !== "send" || text)
      action = { kind: a.kind, ticket: a.ticket.trim(), ...(a.kind === "send" ? { text } : {}) };
  }
  return { say: clip(obj.say, 400), lang: outLang, action };
}

/** One JSON-RPC connection to the app-server, reopened on the next call after it drops. */
export class AppServerClient {
  constructor({
    url = DEFAULT_URL,
    WebSocketImpl = globalThis.WebSocket,
    connectTimeoutMs = 5_000,
  } = {}) {
    this.url = url;
    this.WS = WebSocketImpl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ws = null;
    this.ready = null;
    this.nextId = 0;
    this.pending = new Map();
    this.threads = new Map();
    /** Bumped on every drop: a thread id from an older generation is not trusted. */
    this.generation = 0;
  }

  ensure() {
    if (this.ready) return this.ready;
    const gen = this.generation;
    this.ready = new Promise((resolve, reject) => {
      const ws = new this.WS(this.url);
      this.ws = ws;
      const timer = setTimeout(() => {
        reject(new Error("app-server connect timeout"));
        try {
          ws.close();
        } catch {}
      }, this.connectTimeoutMs);
      ws.onopen = () => {
        this.call("initialize", {
          clientInfo: { name: "live-voice", title: "Live voice", version: "1" },
          capabilities: { experimentalApi: true },
        })
          .then(() => {
            ws.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
            clearTimeout(timer);
            resolve();
          })
          .catch((err) => {
            clearTimeout(timer);
            reject(err);
          });
      };
      ws.onmessage = (e) => this.onMessage(e.data);
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(timer);
        if (this.ws === ws) this.drop(new Error("app-server socket closed"), gen);
        reject(new Error("app-server socket closed"));
      };
    });
    this.ready.catch(() => {
      if (this.generation === gen) this.drop(new Error("app-server connect failed"), gen);
    });
    return this.ready;
  }

  drop(err, gen) {
    if (gen !== this.generation) return;
    this.generation += 1;
    this.ready = null;
    this.ws = null;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    for (const fn of this.threads.values()) fn({ method: "__closed__", params: {} });
    this.threads.clear();
  }

  onMessage(data) {
    let m;
    try {
      m = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      return;
    }
    if (m.id != null && typeof m.method === "string") {
      // A server→client request (an approval, a question for the user): never granted. Without an answer
      // the turn would hang to its timeout; the turn that asked is stopped as a tool attempt.
      try {
        this.ws?.send(
          JSON.stringify({ jsonrpc: "2.0", id: m.id, ...declineServerRequest(m.method) }),
        );
      } catch {}
      const tid = m.params?.threadId;
      if (tid && this.threads.has(tid))
        this.threads.get(tid)({ method: "__refused__", params: { ...m.params, what: m.method } });
      return;
    }
    if (m.id != null && this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error)
        p.reject(new Error(`app-server ${p.method}: ${JSON.stringify(m.error).slice(0, 300)}`));
      else p.resolve(m.result);
      return;
    }
    const tid = m?.params?.threadId;
    if (tid && this.threads.has(tid)) this.threads.get(tid)(m);
  }

  call(method, params, timeoutMs = 10_000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`app-server ${method} timeout`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async request(method, params, timeoutMs) {
    await this.ensure();
    return this.call(method, params, timeoutMs);
  }

  async startThread(developerInstructions) {
    const r = await this.request("thread/start", {
      model: MODEL,
      cwd: "/tmp",
      approvalPolicy: "never",
      sandbox: "read-only",
      developerInstructions,
      dynamicTools: [],
      ephemeral: true,
      persistExtendedHistory: false,
      config: THREAD_CONFIG,
    });
    const id = r?.thread?.id;
    if (!id) throw new Error("app-server thread/start gave no thread id");
    return { id, generation: this.generation };
  }

  /** Let the app-server unload a thread. A thread of an older socket went with that socket. */
  unsubscribe(thread) {
    if (!thread || thread.generation !== this.generation || !this.ws) return Promise.resolve();
    // A turn still running on this thread rejects now instead of hanging to its timeout (re-review C).
    const inFlight = this.threads.get(thread.id);
    this.threads.delete(thread.id);
    inFlight?.({ method: "__released__", params: {} });
    return this.call("thread/unsubscribe", { threadId: thread.id }, 3_000).catch(() => {});
  }

  /** One turn; resolves {text, firstTokenMs, ms}. Rejects on timeout, a failed turn or a dropped socket. */
  async runTurn(threadId, text, timeoutMs = TURN_TIMEOUT_MS) {
    await this.ensure();
    const t0 = Date.now();
    let first = 0;
    let out = "";
    let turnId = null;
    let stopped = false;
    let interrupted = false;
    const interrupt = (id) => {
      if (!id || interrupted) return;
      interrupted = true;
      this.call("turn/interrupt", { threadId, turnId: id }, 3_000).catch(() => {});
    };
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stopped = true;
        this.threads.delete(threadId);
        interrupt(turnId);
        reject(new Error("turn timeout"));
      }, timeoutMs);
      this.threads.set(threadId, (m) => {
        const item = m.method === "item/started" ? m.params?.item?.type : null;
        if (m.method === "__refused__" || (item && !ALLOWED_ITEMS.has(item))) {
          // Hard stop, whatever the thread config offered: the voice brain may only talk.
          stopped = true;
          clearTimeout(timer);
          this.threads.delete(threadId);
          interrupt(m.params?.turnId ?? turnId);
          reject(new Error(`tool use refused: ${item ?? m.params?.what}`));
        } else if (m.method === "item/agentMessage/delta") {
          if (!first) first = Date.now();
          out += m.params.delta ?? "";
        } else if (
          m.method === "turn/completed" ||
          m.method === "__closed__" ||
          m.method === "__released__" ||
          m.method === "error"
        ) {
          clearTimeout(timer);
          this.threads.delete(threadId);
          const status = m.params?.turn?.status;
          if (m.method === "__closed__") reject(new Error("app-server socket closed"));
          else if (m.method === "__released__") {
            stopped = true; // released before turn/start answered: interrupt once its id arrives
            interrupt(turnId);
            reject(new Error("talk session closed"));
          } else if (m.method === "error" || status === "failed") {
            reject(
              new Error(
                `turn failed: ${JSON.stringify(m.params?.turn?.error ?? m.params?.error ?? "").slice(0, 200)}`,
              ),
            );
          } else resolve();
        }
      });
    });
    done.catch(() => {}); // awaited below; a hard stop may reject it before then
    try {
      const r = await this.call("turn/start", { threadId, input: [{ type: "text", text }] });
      turnId = r?.turn?.id ?? null;
      if (stopped) interrupt(turnId);
    } catch (err) {
      this.threads.delete(threadId);
      throw err;
    }
    await done;
    return { text: out, firstTokenMs: first ? first - t0 : null, ms: Date.now() - t0 };
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

/** A one-shot thread: helper answers ("fast Luna") never share the talk thread. */
export async function oneShot(client, instructions, text, timeoutMs = 20_000) {
  const th = await client.startThread(instructions);
  try {
    const r = await client.runTurn(th.id, text, timeoutMs);
    return r.text.trim();
  } finally {
    await client.unsubscribe(th);
  }
}

/** One warm Luna thread per talk session. */
export class LunaSession {
  constructor({
    client,
    instructions = INSTRUCTIONS,
    timeoutMs = TURN_TIMEOUT_MS,
    maxExchanges = 8,
  }) {
    this.client = client;
    this.instructions = instructions;
    this.timeoutMs = timeoutMs;
    this.maxExchanges = maxExchanges;
    this.thread = null;
    this.briefVersion = null;
    this.exchanges = [];
    this.queue = Promise.resolve();
    this.closed = false;
  }

  /** Release the thread on the app-server; a closed session answers with the fallback line. */
  close() {
    this.closed = true;
    this.drop();
  }

  /** Forget the current thread and let the app-server unload it (it may still be busy after a timeout). */
  drop() {
    const old = this.thread;
    this.thread = null;
    if (old) this.client.unsubscribe(old);
  }

  /** The thread, new when none is live; a new thread has lost the brief and the history. */
  async threadId() {
    if (this.closed) throw new Error("talk session closed");
    if (this.thread && this.thread.generation === this.client.generation)
      return { id: this.thread.id, fresh: false };
    this.thread = await this.client.startThread(this.instructions);
    if (this.closed) {
      this.drop();
      throw new Error("talk session closed");
    }
    this.briefVersion = null;
    return { id: this.thread.id, fresh: true };
  }

  inputFor(brief, heard, lang, fresh) {
    const parts = [];
    if (brief && brief.version !== this.briefVersion)
      parts.push(`BRIEF (version ${brief.version}):\n${brief.text}`);
    if (fresh && this.exchanges.length) {
      parts.push(
        `EARLIER IN THIS TALK:\n${this.exchanges.map((x) => `him: ${x.heard}\nyou: ${x.say}`).join("\n")}`,
      );
    }
    parts.push(`HEARD (${lang === "es" ? "es" : "en"}): ${heard}`);
    return parts.join("\n\n");
  }

  /** Start the thread and hand it the brief, so his first question meets a warm thread. */
  warm(brief) {
    return this.serial(async () => {
      const { id } = await this.threadId();
      const text = `BRIEF (version ${brief.version}):\n${brief.text}\n\nThe owner opened the talk. Reply {"say": "Ready, sir.", "lang": "en", "action": null}.`;
      await this.client.runTurn(id, text, 20_000);
      this.briefVersion = brief.version;
    }).catch((err) => {
      this.drop();
      throw err;
    });
  }

  serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** {say, lang, action, ms, firstTokenMs, error?}; never rejects. */
  ask(heard, brief, lang = "en") {
    return this.serial(async () => {
      const t0 = Date.now();
      try {
        const { id, fresh } = await this.threadId();
        const input = this.inputFor(brief, heard, lang, fresh);
        const r = await this.client.runTurn(id, input, this.timeoutMs);
        if (brief) this.briefVersion = brief.version;
        const reply = normalizeReply(r.text, lang);
        this.remember(heard, reply.say);
        return { ...reply, ms: Date.now() - t0, firstTokenMs: r.firstTokenMs };
      } catch (err) {
        // A timed-out, refused or broken thread may still be busy: release it, the next turn starts fresh.
        this.drop();
        const l = lang === "es" ? "es" : "en";
        return {
          say: FALLBACK_SAY[l],
          lang: l,
          action: null,
          ms: Date.now() - t0,
          firstTokenMs: null,
          error: err.message,
        };
      }
    });
  }

  remember(heard, say) {
    this.exchanges.push({ heard: clip(heard, 300), say: clip(say, 300) });
    if (this.exchanges.length > this.maxExchanges)
      this.exchanges.splice(0, this.exchanges.length - this.maxExchanges);
  }
}
