/**
 * Runs a shipped `*.workflow.js` recipe script with stubbed globals, so a test can see which agents it
 * would start and with what prompt. No agent runs and nothing is written.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export interface AgentCall {
  prompt: string;
  label: string;
  opts: Record<string, unknown>;
}

export interface WorkflowRun {
  calls: AgentCall[];
  logs: string[];
  result: unknown;
}

type AgentReply = (call: AgentCall) => unknown;
type AsyncFn = (...args: unknown[]) => Promise<unknown>;

/** `script` is relative to the plugin's `recipes/` folder. */
export async function runWorkflowScript(
  script: string,
  args: unknown,
  reply: AgentReply,
  calls: AgentCall[] = [],
): Promise<WorkflowRun> {
  const file = fileURLToPath(new URL(`../recipes/${script}`, import.meta.url));
  const source = fs.readFileSync(file, "utf-8").replace(/^export const meta\b/m, "const meta");
  const logs: string[] = [];
  const agent = async (prompt: string, opts: Record<string, unknown> = {}) => {
    const call = { prompt, label: typeof opts.label === "string" ? opts.label : "", opts };
    calls.push(call);
    return reply(call);
  };
  const parallel = (jobs: Array<() => Promise<unknown>>) => Promise.all(jobs.map((job) => job()));
  const pipeline = (items: unknown[], ...stages: AsyncFn[]) =>
    Promise.all(
      items.map(async (item, index) => {
        let previous: unknown = item;
        for (const stage of stages) {
          previous = await stage(previous, item, index);
        }
        return previous;
      }),
    );
  const AsyncFunction = (async () => {}).constructor as new (...parts: string[]) => AsyncFn;
  const body = new AsyncFunction("args", "log", "phase", "agent", "parallel", "pipeline", source);
  const result = await body(
    args,
    (line: string) => logs.push(line),
    () => {},
    agent,
    parallel,
    pipeline,
  );
  return { calls, logs, result };
}
