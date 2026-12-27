// FORK 2026-12-20. One useful retry for a model on our own machine.
// FOR: 2026-12-20, the Spark left the network and the session runner sent the same prompt four times in 14 s
//      (2, 4 and 8 s apart), each failure leaving an empty row. The SSH tunnel alone needs 10 to 20 s to reconnect.
// HOW: when the connection fails before any byte of the answer, wait for the host to answer /api/version, then
//      send the request once more. When it does not come back, fail with a wording the session runner does not
//      retry; core turns it into plain words (src/agents/local-model-host.ts).
import { isLocalOllamaBaseUrl } from "./discovery-shared.js";

const WAIT_MS = 40_000;
const POLL_MS = 3_000;
const PROBE_TIMEOUT_MS = 5_000;

const CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** The connect error code of a failed fetch, looked up through its causes. */
export function connectErrorCode(err: unknown): string | undefined {
  let current = err;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const { code, cause, errors } = current as {
      code?: unknown;
      cause?: unknown;
      errors?: unknown[];
    };
    if (typeof code === "string" && CONNECT_CODES.has(code)) {
      return code;
    }
    current = cause ?? errors?.[0];
  }
  return undefined;
}

async function hostAnswers(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(new URL("/api/version", baseUrl), {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/** Runs `send`; on a connect error waits for the local host and sends once more. */
export async function sendWithHostWait<T>(params: {
  baseUrl: string;
  signal?: AbortSignal;
  send: () => Promise<T>;
  note?: (line: string) => void;
  waitMs?: number;
  pollMs?: number;
}): Promise<T> {
  let code: string | undefined;
  try {
    return await params.send();
  } catch (err) {
    code = connectErrorCode(err);
    if (!code || params.signal?.aborted || !isLocalOllamaBaseUrl(params.baseUrl)) {
      throw err;
    }
  }
  const host = new URL(params.baseUrl).host;
  const startedAt = Date.now();
  while (Date.now() - startedAt < (params.waitMs ?? WAIT_MS) && !params.signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, params.pollMs ?? POLL_MS));
    if (params.signal?.aborted || !(await hostAnswers(params.baseUrl))) {
      continue;
    }
    params.note?.(
      `host=${host} code=${code} back after ${Date.now() - startedAt} ms, sending again`,
    );
    try {
      return await params.send();
    } catch (err) {
      code = connectErrorCode(err);
      if (!code) {
        throw err;
      }
      break;
    }
  }
  params.signal?.throwIfAborted();
  params.note?.(`host=${host} code=${code} still down after ${Date.now() - startedAt} ms`);
  throw new Error(`Local model host is unreachable (${host}, ${code})`);
}
