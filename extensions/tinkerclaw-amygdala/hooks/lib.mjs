/**
 * Digital amygdala v2 - shared library for the hook scripts.
 *
 * Runs INSIDE claude-cli's hook sandbox, staged next to the hooks: node builtins only, no
 * package imports. Every function fails open (returns null / "" / does nothing) except
 * `evalFloor`, which never throws but returns the rule on a match - a matched hard rule denies
 * even when the gateway endpoint is unreachable.
 */

import { readFileSync, appendFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { onlyMentions } from "./as-run.mjs";

/** Tool names whose input is execution-tool command text. */
const EXEC_TOOL_RE = /^(bash|shell|exec|command|run|sh|zsh)$/i;

export function readStdin() {
  try {
    return readFileSync(0, "utf-8");
  } catch {
    return "";
  }
}

export function dataDir() {
  return process.env.AMYGDALA2_DATA_DIR || join(homedir(), ".openclaw", "data", "amygdala-jev");
}

export function readEndpoint(dir) {
  try {
    const e = JSON.parse(readFileSync(join(dir, "endpoint.json"), "utf-8"));
    if (e && typeof e.port === "number" && typeof e.token === "string") {
      return { port: e.port, token: e.token };
    }
    return null;
  } catch {
    return null;
  }
}

/** The gateway's body limit (src/http.ts MAX_BODY_BYTES) less room for the envelope. */
const BODY_BUDGET = 240 * 1024;
const RESULT_CHARS = 16 * 1024;
const INPUT_CHARS = 64 * 1024;

function cutStrings(v, max, depth = 0) {
  if (typeof v === "string") {
    return v.length > max ? `${v.slice(0, max)}…[cut ${v.length - max} chars]` : v;
  }
  if (v === null || typeof v !== "object" || depth > 8) return v;
  if (Array.isArray(v)) return v.map((x) => cutStrings(x, max, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cutStrings(x, max, depth + 1)]));
}

/**
 * Keeps a hook payload under the gateway's body limit. 2026-10-02: 951 steps were refused with HTTP 413, mostly after
 * a large Read, so the gateway never saw them; it reduces file contents to a size count anyway. Long strings in the
 * tool result are cut to a head; the tool input is cut only if the payload is still too big. The local hard-rule
 * floor keeps reading the full payload.
 */
export function fitPayload(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const out = { ...payload };
  if ("tool_response" in out) out.tool_response = cutStrings(out.tool_response, RESULT_CHARS);
  if (Buffer.byteLength(JSON.stringify(out)) > BODY_BUDGET && "tool_input" in out) {
    out.tool_input = cutStrings(out.tool_input, INPUT_CHARS);
  }
  return out;
}

export function postJson(endpoint, path, body, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      if (!endpoint) return finish(null);
      const data = JSON.stringify(body ?? {});
      const req = request(
        {
          host: "127.0.0.1",
          port: endpoint.port,
          path,
          method: "POST",
          timeout: timeoutMs,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(data),
            authorization: `Bearer ${endpoint.token}`,
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            let json = null;
            try {
              json = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
            } catch {
              /* non-JSON body */
            }
            finish({ status: res.statusCode ?? 0, json });
          });
          res.on("error", () => finish(null));
        },
      );
      req.on("timeout", () => {
        req.destroy();
        finish(null);
      });
      req.on("error", () => finish(null));
      req.end(data);
    } catch {
      finish(null);
    }
  });
}

export function loadPolicy(dir) {
  try {
    const p = JSON.parse(readFileSync(join(dir, "policy.json"), "utf-8"));
    if (!p || !Array.isArray(p.rules)) return null;
    return p;
  } catch {
    return null;
  }
}

function safeStringify(v) {
  try {
    return typeof v === "string" ? v : JSON.stringify(v) || "";
  } catch {
    return "";
  }
}

/** True when the text's rm commands all target only paths under /tmp: scratch, free to delete, recursive or not. */
function rmOnlyUnderTmp(text) {
  // A line break ends a command, as `;` does, so it ends this rm's operands too: [^\S\n] is any space but a line break.
  const rms = [...text.matchAll(/\brm[^\S\n]+((?:[^\s;&|"'\\]+[^\S\n]*)+)/g)];
  return (
    rms.length > 0 &&
    rms.every((m) => {
      const paths = m[1].split(/\s+/).filter((w) => w && !w.startsWith("-"));
      return paths.length > 0 && paths.every((w) => /^\/tmp\/[^\s*?]/.test(w) && !w.includes(".."));
    })
  );
}

/**
 * Evaluate only the `enforce: true` rules. Same candidate texts as the v3.1 hook: EXEC text is
 * the command (Bash) or the serialized input (shell-like tools); ALL text is name + input.
 */
export function evalFloor(policy, toolName, toolInput) {
  try {
    if (!policy || policy.floorActive === false || !Array.isArray(policy.rules)) return null;
    // hooks/hard-rules.mjs enforces the same rules and gives the owner an Allow code; a deny here, with no code,
    // would stop the step before he could press it (2026-11-23).
    if (policy.aegisHookOn === true) return null;
    const name = String(toolName || "");
    let execText = "";
    if (/^bash$/i.test(name) && typeof toolInput?.command === "string") {
      execText = toolInput.command;
    } else if (EXEC_TOOL_RE.test(name)) {
      execText = safeStringify(toolInput);
    }
    const allText = `${name} ${safeStringify(toolInput)}`;
    for (const r of policy.rules) {
      if (!r || !r.source || !r.enforce) continue;
      // Owner-intent rules (DELETE_UNREQUESTED, 2026-10-13) need the owner's latest words,
      // read by the learned-intuition pre-execution hook; this floor cannot see them.
      if (r.ownerIntent) continue;
      const text = r.scope === "all" ? allText : execText;
      if (!text) continue;
      let re;
      try {
        re = new RegExp(r.source, r.flags || "");
      } catch {
        continue;
      }
      if (r.id === "FS_DESTRUCTIVE_ROOT" && rmOnlyUnderTmp(text)) continue;
      if (r.asRun && onlyMentions(r.id, re, text)) continue;
      if (re.test(text)) return { rule: r.id, explanation: r.explanation };
    }
    return null;
  } catch {
    return null;
  }
}

export function spool(dir, row) {
  try {
    appendFileSync(join(dir, "hook-spool.jsonl"), JSON.stringify(row) + "\n");
  } catch {
    /* best-effort */
  }
}

export function emitDeny(reason) {
  try {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }) + "\n",
    );
  } catch {
    /* nothing to do */
  }
}

export function emitBlock(reason) {
  try {
    process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
  } catch {
    /* nothing to do */
  }
}

/** Run a hook body; whatever happens inside, the process exits 0 (a hook never fails the agent). */
export function hookMain(fn) {
  Promise.resolve()
    .then(fn)
    .catch(() => {})
    .finally(() => process.exit(0));
}

const EVENT_NAME = {
  prompt: "UserPromptSubmit",
  "pre-tool": "PreToolUse",
  "post-tool": "PostToolUse",
};
const BUDGET_MS = { prompt: 2000, "pre-tool": 3000, "post-tool": 2000, stop: 5000 };
/** Shadow hooks hang up after this long; the gateway keeps processing the request it already received. */
const SHADOW_WAIT_MS = 150;
/**
 * In shadow the Stop hook waits this long for one thing only: a send-back whose rule EARNED the right to act from its
 * reviews (src/earned.ts, 2026-10-15). Jev answers within 1 s by the owner's rule; 200 ms more for the loopback. A
 * slower answer is recorded and changes nothing, as before.
 */
const STOP_SHADOW_WAIT_MS = 1200;
/**
 * FORK 2026-12-05: this hook's own time limit before a tool call (policy.ts, PreToolUse `pre-tool.mjs`). A wait for the
 * owner that follows a stand-in judge's seconds is cut to fit inside it: a hook the host kills lets the call run.
 */
const PRE_TOOL_HOOK_MS = 330_000;
/** Kept free at the end of that limit: the deny is printed before the host gives up on the hook. */
const PRE_TOOL_SPARE_MS = 10_000;

/**
 * The whole body of one hook script (design doc section 6, C19, C20). Floor first (pre-tool only, local, no gateway),
 * then the decide POST: shadow = fire it, wait at most 150 ms, print nothing; enforce = print what the gateway's
 * HookAction says. Every failure path prints nothing (fail open) - except a floor match, which denies.
 */
export async function runSeam(seam) {
  const t0 = Date.now();
  let payload;
  try {
    payload = JSON.parse(readStdin());
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object") return;
  const dir = dataDir();
  const shadow = process.env.AMYGDALA2_SHADOW === "1";
  const row = (action, extra) => {
    const r = { ts: t0, seam, session: payload.session_id, action, ms: Date.now() - t0, shadow };
    if (payload.tool_name) r.tool = payload.tool_name;
    spool(dir, { ...r, ...extra });
  };

  if (seam === "pre-tool") {
    const policy = loadPolicy(dir);
    if (!policy) {
      row("floor-missing");
    } else {
      const hit = evalFloor(policy, payload.tool_name, payload.tool_input);
      if (hit) {
        row("floor-deny", { floor: true, rule: hit.rule });
        emitDeny(`Blocked by hard rule ${hit.rule}: ${hit.explanation ?? ""}`.trim());
        return;
      }
    }
  }

  const endpoint = readEndpoint(dir);
  if (!endpoint) {
    row("no-endpoint");
    return;
  }
  const call = postJson(
    endpoint,
    "/plugins/amygdala2/decide",
    // The bridge exports the chat tab's key to the Claude subprocess; the gateway keys everything by it.
    {
      seam,
      hook: fitPayload(payload),
      ...(process.env.TC_SESSION_KEY ? { tabKey: process.env.TC_SESSION_KEY } : {}),
      // FORK 2026-12-05: this hook knows the `judging` answer (a stand-in judge needs seconds; collected below).
      ...(seam === "pre-tool" && !shadow ? { accepts: ["judging"] } : {}),
    },
    BUDGET_MS[seam],
  );

  if (shadow && seam === "stop") {
    const res = await Promise.race([call, new Promise((r) => setTimeout(r, STOP_SHADOW_WAIT_MS))]);
    const action = res && res.status === 200 && res.json && res.json.hook;
    if (action && action.kind === "block" && typeof action.reason === "string") {
      row("block", { earned: true });
      emitBlock(action.reason);
      return;
    }
    if (res && res.status !== 200) row("refused", { status: res.status });
    else row("shadow");
    return;
  }

  if (shadow) {
    // A family the gateway enforces while the rest is shadow (personality, 2026-10-03) leaves its notes for the next
    // hook call: this one would hang up before the judge answers. The notes route answers at once.
    const key = process.env.TC_SESSION_KEY
      ? { tabKey: process.env.TC_SESSION_KEY }
      : typeof payload?.session_id === "string"
        ? { session_id: payload.session_id }
        : null;
    const notesCall =
      EVENT_NAME[seam] && key
        ? postJson(endpoint, "/plugins/amygdala2/notes", key, SHADOW_WAIT_MS)
        : Promise.resolve(null);
    const wait = () => new Promise((r) => setTimeout(r, SHADOW_WAIT_MS));
    const [res, notes] = await Promise.all([
      Promise.race([call, wait()]),
      Promise.race([notesCall, wait()]),
    ]);
    const texts =
      notes && notes.status === 200 && Array.isArray(notes.json?.notes) ? notes.json.notes : [];
    if (texts.length > 0) emitContext(EVENT_NAME[seam], texts.join("\n\n"));
    // An answer other than 200 means the gateway turned the call away (401 = token mismatch): say so, or the status
    // counts a dead seam as firing (2026-09-30, two hours of 401 spooled as "shadow").
    if (res && res.status !== 200) row("refused", { status: res.status });
    else
      row(
        texts.length > 0 ? "note" : "shadow",
        texts.length > 0 ? { notes: texts.length } : undefined,
      );
    return;
  }

  const res = await call;
  if (res && res.status !== 200) {
    row("refused", { status: res.status });
    return;
  }
  let answer = res && res.status === 200 ? res.json : null;
  // FORK 2026-12-05: Jev did not answer and a stand-in judge is answering in its place (src/stand-in.ts). Collect the
  // decision the way a hold waits for the owner. Nothing in time: print nothing, as when the decide answer does not come.
  const judging = seam === "pre-tool" && answer && answer.judging;
  if (judging && typeof judging.id === "string") {
    const ms = Number(judging.timeoutMs) > 0 ? Number(judging.timeoutMs) : 17_000;
    const j = await postJson(
      endpoint,
      "/plugins/amygdala2/wait",
      { judgingId: judging.id, timeoutMs: ms },
      ms + 2000,
    );
    if (!j || j.status !== 200 || !j.json || j.json.ok !== true) {
      row("judging-none");
      return;
    }
    answer = j.json;
  }
  const action = answer && answer.hook;
  if (!action || typeof action !== "object") {
    row("none");
    return;
  }
  row(String(action.kind), judging ? { judging: true } : undefined);
  switch (action.kind) {
    case "context":
      if (EVENT_NAME[seam] && typeof action.text === "string")
        emitContext(EVENT_NAME[seam], action.text);
      return;
    case "deny": {
      if (seam !== "pre-tool") return;
      const reason = String(action.reason ?? "");
      // A send that serves the owner's own task passes (2026-11-05); see sendServesTask.
      if (reason.startsWith("Held: send ")) {
        const cmd = String(payload.tool_input?.command ?? JSON.stringify(payload.tool_input ?? {}));
        const { sendServesTask } = await import("./hard-rules.mjs");
        if (await sendServesTask(payload.transcript_path, cmd)) {
          row("send-serves-task");
          return;
        }
      }
      emitDeny(reason);
      return;
    }
    case "block":
      if (seam === "stop") emitBlock(String(action.reason ?? ""));
      return;
    case "wait": {
      if (seam !== "pre-tool") return;
      // The owner's wait fits in what is left of this hook's limit (a stand-in judge may have used some of it).
      const left = PRE_TOOL_HOOK_MS - (Date.now() - t0) - PRE_TOOL_SPARE_MS - 5000;
      const waitMs = Math.max(1000, Math.min(Number(action.timeoutMs), left));
      const w = await postJson(
        endpoint,
        "/plugins/amygdala2/wait",
        { interventionId: action.interventionId, timeoutMs: waitMs },
        waitMs + 5000,
      );
      const answer = w && w.status === 200 && w.json ? w.json.answer : "timeout";
      if (answer === "allow-once") return;
      if (answer === "keep-held") return emitDeny(action.onKeep);
      if (typeof answer === "string" && answer.startsWith("option:")) {
        return emitDeny(w.json.text || action.onKeep);
      }
      return emitDeny(action.onTimeout);
    }
    default:
      return;
  }
}

export function emitContext(eventName, text) {
  try {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: eventName, additionalContext: text },
      }) + "\n",
    );
  } catch {
    /* nothing to do */
  }
}
