/**
 * How the live `amygdala.hook` event reaches the pages (2026-11-22). The plugin API has no `broadcast`: the gateway
 * hands it only to a method handler, in `context.broadcast` (tinkerclaw-amygdala src/broadcast.ts found the same fault
 * on 2026-10-22). The hook tail called `api.broadcast?.()`, which was undefined, so a held step never reached an open
 * page: its pink bubble and its Allow button showed only after a reload seeded them from `amygdala.feed`.
 *
 * One holder per process, not per start: the gateway runs register() several times, and the runtime that tails the
 * spool is not always the one whose method the page calls. The page asks for `amygdala.feed` every time it connects,
 * so the holder fills before a hold matters.
 */
export type HookBroadcastCounts = { attempted?: number; sent?: number };
export type HookBroadcastFn = (event: string, payload: unknown) => HookBroadcastCounts | void;

const KEY = Symbol.for("tinkerclaw.learned-intuition.broadcast");
type Holder = { [KEY]?: HookBroadcastFn };

/** Keep the first broadcast a method call hands over; later calls carry the same one. */
export function captureHookBroadcast(context: unknown): void {
  const fn = (context as { broadcast?: unknown } | null | undefined)?.broadcast;
  if (typeof fn !== "function") return;
  const g = globalThis as Holder;
  g[KEY] ??= fn as HookBroadcastFn;
}

/** The broadcast to use now: the API's own if a host ever provides one, else the captured one, else nothing. */
export function currentHookBroadcast(api: unknown): HookBroadcastFn | undefined {
  const own = (api as { broadcast?: unknown } | null | undefined)?.broadcast;
  if (typeof own === "function") return own as HookBroadcastFn;
  return (globalThis as Holder)[KEY];
}

/** Tests only: forget the captured broadcast. */
export function resetHookBroadcastForTests(): void {
  delete (globalThis as Holder)[KEY];
}
