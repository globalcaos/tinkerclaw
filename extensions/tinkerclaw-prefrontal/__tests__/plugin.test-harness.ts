import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { vi } from "vitest";
import register from "../index.js";
import type { PrefrontalTreeResponse } from "../prefrontal-types.js";

// Registers the real plugin against a fake api and drives its hooks and gateway methods as the gateway does.

type Bag = Record<string, unknown>;
export type PromptParts = { prependContext?: string; prependSystemContext?: string };

/** The plugin keeps its state files under the home folder; a test run must never touch the live ones. */
export function useTempHome(): { home: string; restore: () => void } {
  const previous = { HOME: process.env.HOME, OPENCLAW_HOME: process.env.OPENCLAW_HOME };
  const home = mkdtempSync(path.join(os.tmpdir(), "prefrontal-plugin-"));
  process.env.HOME = home;
  process.env.OPENCLAW_HOME = home;
  const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
  return {
    home,
    restore() {
      homedir.mockRestore();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** `timers` also starts the plugin's polls, as the gateway does; use fake timers with it. */
export function registerPlugin(opts: { config?: Bag; timers?: boolean } = {}) {
  const hooks: Array<{ name: string; run: (e: Bag, c: Bag) => unknown; priority: number }> = [];
  const methods = new Map<string, (request: Bag) => unknown>();
  const routes: Array<{ path: string; handler: (req: unknown, res: unknown) => unknown }> = [];
  const trees: PrefrontalTreeResponse[] = [];
  const updates: string[] = [];
  const logs: string[] = [];
  const log = (level: string) => (message: string) => void logs.push(`${level} ${message}`);
  const api = createTestPluginApi({
    id: "tinkerclaw-prefrontal",
    registrationMode: opts.timers ? "full" : "setup-runtime",
    logger: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
    config: {
      plugins: { entries: { "tinkerclaw-prefrontal": { config: opts.config ?? {} } } },
    } as never,
    on: ((name: string, run: never, hookOpts?: { priority?: number }) =>
      void hooks.push({ name, run, priority: hookOpts?.priority ?? 0 })) as never,
    registerGatewayMethod: ((name: string, handler: never) =>
      void methods.set(name, handler)) as never,
    registerHttpRoute: ((route: never) => void routes.push(route)) as never,
  });
  (api as unknown as { broadcast: unknown }).broadcast = (
    _event: string,
    payload: { data?: { phase?: string; tree?: PrefrontalTreeResponse; markdown?: string } },
  ) => {
    if (payload.data?.phase === "prefrontal-tree" && payload.data.tree) {
      trees.push(structuredClone(payload.data.tree));
    } else if (payload.data?.phase === "prefrontal-update" && payload.data.markdown) {
      updates.push(payload.data.markdown);
    }
  };
  register(api as never);

  async function fire(name: string, event: Bag = {}, ctx: Bag = {}): Promise<unknown[]> {
    const handlers = hooks
      .filter((h) => h.name === name)
      .toSorted((a, b) => b.priority - a.priority);
    const results: unknown[] = [];
    for (const handler of handlers) {
      results.push(await handler.run(event, ctx));
    }
    return results;
  }

  return {
    /** Every tree the plugin broadcast, oldest first. */
    trees,
    /** The status notes it broadcast ("started", "finished", "appears stuck"). */
    updates,
    logs,
    fire,
    /** Runs a gateway method and returns what it answered. */
    async call<T = Bag>(method: string, params: Bag = {}): Promise<T> {
      let answer: unknown;
      await methods.get(method)?.({
        params,
        respond: (_ok: boolean, payload: unknown) => {
          answer = payload;
        },
      });
      return answer as T;
    },
    /** Asks one of its web addresses and returns the parsed answer. */
    async get<T = Bag>(url: string): Promise<T> {
      let body = "";
      const res = { writeHead: () => res, end: (text = "") => void (body = text) };
      await routes
        .find((r) => url.startsWith(r.path))
        ?.handler({ url, method: "GET", headers: {} }, res);
      return JSON.parse(body) as T;
    },
    /** What all handlers of before_prompt_build add to one turn, joined in the gateway's order. */
    async prompt(prompt: string, ctx: Bag = {}): Promise<PromptParts> {
      const parts = (await fire("before_prompt_build", { prompt, messages: [] }, ctx)) as Array<
        PromptParts | undefined
      >;
      const join = (key: keyof PromptParts) =>
        parts
          .map((p) => p?.[key])
          .filter(Boolean)
          .join("\n\n") || undefined;
      return {
        prependContext: join("prependContext"),
        prependSystemContext: join("prependSystemContext"),
      };
    },
  };
}
