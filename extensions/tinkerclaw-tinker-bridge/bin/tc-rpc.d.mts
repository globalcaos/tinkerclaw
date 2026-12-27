// Types for tc-rpc.mjs, which ships as plain JavaScript so a worker runs it with `node` and nothing
// else. src/worker-mcp.ts calls callGateway from inside the gateway (the worker RPC route).

export declare const PROTOCOL_VERSION: number;
export declare const METHOD_SCOPES: Readonly<Record<string, readonly string[]>>;
export declare const DEFAULT_TIMEOUT_MS: number;
export declare const EXIT: Readonly<{
  OK: 0;
  RPC_ERROR: 1;
  USAGE: 2;
  NOT_SENT: 3;
  OUTCOME_UNKNOWN: 5;
  INTERNAL: 6;
}>;

export type TcRpcResult = { code: number; out?: string; err?: string };

/** An answer's JSON without the secrets, which are cut from its strings and names. */
export declare function redactJson(json: string, ...secrets: string[]): string;

export declare function callGateway(call: {
  url: string;
  origin: string;
  token: string;
  method: string;
  params: unknown;
  scopes: readonly string[];
  timeoutMs: number;
}): Promise<TcRpcResult>;

export declare function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io?: { stdout: { write(text: string): unknown }; stderr: { write(text: string): unknown } },
): Promise<number>;
