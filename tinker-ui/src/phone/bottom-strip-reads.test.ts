// D8 (2026-12-27): the bottom strip's reads inside the Jarvis app. In phone mode phone.css hides the strip outright
// (`body.phone .context-timeline, body.phone .bottom-right-panel { display: none !important }`, no drawer or rim tab
// opens it), yet every page open, turn end, chat switch and history merge still read for it: the context treemap
// (`forensic.getLive`), the response map (`forensic.getResponseLive`) and the context timeline (`anatomy.session`, or
// `anatomy.recent` in All mode, plus its two turn-time `/tinker/api/context-anatomy` polls).
//
// app.ts cannot be imported, so its real functions are lifted out of its source (as in reauth-window.test.ts) and run
// in jsdom against the real panel modules and a gateway that counts what it is asked.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountContextTimeline } from "../panels/context-timeline";
import { mountContextTreemap } from "../panels/context-treemap";
import { mountResponseTreemap } from "../panels/response-treemap";
import * as battery from "./battery";

const srcRoot = ["tinker-ui/src", "src"]
  .map((p) => join(process.cwd(), p))
  .find((p) => existsSync(join(p, "app.ts")));
if (!srcRoot) {
  throw new Error(`tinker-ui/src not found from ${process.cwd()}`);
}
const APP = readFileSync(join(srcRoot, "app.ts"), "utf8");

/** A top-level `function name(` of app.ts, to its closing brace. Absent (the code before the fix): a stub that says so. */
function lift(name: string): string {
  const start = APP.indexOf(`\nfunction ${name}(`);
  if (start < 0) {
    return `function ${name}() { throw new Error("not in app.ts: function ${name}"); }`;
  }
  return APP.slice(start + 1, APP.indexOf("\n}\n", start) + 3);
}

const LIFTED = [
  "refreshTreemap",
  "updateResponseMap",
  "refreshTimelineRespectingMode",
  "watchBottomStripForReload",
  "timelineTurnPollWanted",
] as const;

type Page = {
  refreshTreemap(): void;
  updateResponseMap(): void;
  refreshTimelineRespectingMode(): void;
  watchBottomStripForReload(): void;
  timelineTurnPollWanted(sk: string): boolean;
};

const observers: MutationObserver[] = [];
class TrackedObserver extends MutationObserver {
  constructor(cb: MutationCallback) {
    super(cb);
    observers.push(this);
  }
}

function loadPage(deps: Record<string, unknown>): Page {
  const js = ts.transpileModule(
    [
      "function page(deps) {",
      "  const { $, isJarvisApp, skipBottomStripRead, bottomStripHidden, takeBottomStripStale, MutationObserver } = deps;",
      "  let timelineCtrl = deps.timelineCtrl;",
      "  let sessions = deps.sessions;",
      "  let sessionKey = deps.sessionKey;",
      ...LIFTED.map(lift),
      `  return { ${LIFTED.join(", ")} };`,
      "}",
    ].join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } },
  ).outputText;
  return new Function(`${js}\nreturn page;`)()(deps) as Page;
}

const SK = "agent:main:tinker:strip";
let calls: string[] = [];

async function gateway(method: string): Promise<unknown> {
  calls.push(method);
  if (method === "forensic.getResponseLive") {
    return { callCount: 0 };
  }
  if (method === "anatomy.session" || method === "anatomy.recent") {
    return { events: [] };
  }
  return { totals: { chars: 0, estimated_tokens: 0 }, meta: { model: "" } };
}

/** The strip as init() builds it, the three real panels mounted on it, and the lifted functions over them. */
function openPage(opts: { app: boolean; body: string[] }) {
  document.body.className = opts.body.join(" ");
  document.body.innerHTML = `
    <div class="context-timeline" id="context-timeline"></div>
    <div class="bottom-right-panel" id="bottom-right-panel">
      <div id="treemap-canvas"></div>
      <div id="response-canvas"></div>
      <div id="treemap-footer"><span id="brp-meta"></span></div>
    </div>`;
  const win = window as unknown as { JarvisNative?: unknown };
  if (opts.app) {
    win.JarvisNative = { isApp: () => true };
  } else {
    delete win.JarvisNative;
  }
  const $ = (id: string) => document.getElementById(id);
  // Looked up once, before either mount, as init() does: the first mount empties the footer.
  const tmFooter = $("treemap-footer")!;
  const brpMeta = $("brp-meta")!;
  mountContextTreemap($("treemap-canvas")!, tmFooter, brpMeta, gateway, () => SK, brpMeta);
  mountResponseTreemap($("response-canvas")!, tmFooter, brpMeta, gateway, () => SK, brpMeta);
  const timelineCtrl = mountContextTimeline(
    $("context-timeline")!,
    () => undefined,
    () => SK,
    () => "",
    undefined,
    undefined,
    undefined,
    () => ({}),
    gateway,
  );
  const page = loadPage({
    $,
    isJarvisApp: battery.isJarvisApp,
    skipBottomStripRead: (battery as Record<string, unknown>).skipBottomStripRead,
    bottomStripHidden: (battery as Record<string, unknown>).bottomStripHidden,
    takeBottomStripStale: (battery as Record<string, unknown>).takeBottomStripStale,
    MutationObserver: TrackedObserver,
    timelineCtrl,
    sessions: [{ key: SK }],
    sessionKey: SK,
  });
  return { page, timelineCtrl };
}

/** Boot, a turn's end and a chat switch each run these three (app.ts hello handler, chat final, the view helper). */
function readStrip(page: Page): void {
  page.refreshTreemap();
  page.updateResponseMap();
  page.refreshTimelineRespectingMode();
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const STRIP_READS = ["forensic.getLive", "forensic.getResponseLive", "anatomy.session"];

beforeEach(() => {
  calls = [];
  (battery as { takeBottomStripStale?: () => boolean }).takeBottomStripStale?.();
});

afterEach(() => {
  for (const o of observers.splice(0)) {
    o.disconnect();
  }
  delete (window as unknown as { JarvisNative?: unknown }).JarvisNative;
  document.body.className = "";
  document.body.innerHTML = "";
});

describe("the bottom strip's reads", () => {
  it("lifts the real functions out of app.ts", () => {
    for (const name of ["refreshTreemap", "updateResponseMap", "refreshTimelineRespectingMode"]) {
      expect(APP.indexOf(`\nfunction ${name}(`)).toBeGreaterThan(0);
    }
  });

  it("mounting the panels reads nothing", async () => {
    openPage({ app: true, body: ["phone"] });
    await settle();
    expect(calls).toEqual([]);
  });

  it("a desktop browser reads all three, as before", async () => {
    const { page } = openPage({ app: false, body: [] });
    readStrip(page);
    await settle();
    expect(calls.toSorted()).toEqual(STRIP_READS.toSorted());
  });

  it("a narrow browser in phone mode reads as before: the rule is the app's", async () => {
    const { page } = openPage({ app: false, body: ["phone"] });
    readStrip(page);
    await settle();
    expect(calls.toSorted()).toEqual(STRIP_READS.toSorted());
  });

  it("the app outside phone mode reads as before", async () => {
    const { page } = openPage({ app: true, body: [] });
    readStrip(page);
    await settle();
    expect(calls.toSorted()).toEqual(STRIP_READS.toSorted());
  });

  it("the app in phone mode reads none of them, whichever drawer is open", async () => {
    for (const body of [["phone"], ["phone", "phone-right-open"], ["phone", "phone-left-open"]]) {
      calls = [];
      const { page } = openPage({ app: true, body });
      readStrip(page);
      readStrip(page);
      await settle();
      expect({ body, calls }).toEqual({ body, calls: [] });
    }
  });

  it("the app in phone mode does not read the All-sessions timeline either", async () => {
    const { page, timelineCtrl } = openPage({ app: true, body: ["phone"] });
    timelineCtrl.setFilterMode("all");
    page.refreshTimelineRespectingMode();
    await settle();
    expect(calls).toEqual([]);
  });

  it("reads all three once when phone mode goes off, and not again", async () => {
    const { page } = openPage({ app: true, body: ["phone"] });
    page.watchBottomStripForReload();
    readStrip(page);
    await settle();
    expect(calls).toEqual([]);
    // The drawers open and close: the strip is still hidden.
    document.body.classList.add("phone-right-open");
    document.body.classList.remove("phone-right-open");
    await settle();
    expect(calls).toEqual([]);
    document.body.classList.remove("phone");
    await settle();
    expect(calls.toSorted()).toEqual(STRIP_READS.toSorted());
    calls = [];
    document.body.classList.add("phone-keyboard");
    await settle();
    expect(calls).toEqual([]);
  });

  it("nothing skipped, nothing read when phone mode goes off", async () => {
    const { page } = openPage({ app: true, body: ["phone"] });
    page.watchBottomStripForReload();
    document.body.classList.remove("phone");
    await settle();
    expect(calls).toEqual([]);
  });
});

describe("the turn-time anatomy polls", () => {
  it("read for the timeline only where the strip is on screen", () => {
    expect(openPage({ app: false, body: [] }).page.timelineTurnPollWanted(SK)).toBe(true);
    expect(openPage({ app: false, body: ["phone"] }).page.timelineTurnPollWanted(SK)).toBe(true);
    expect(openPage({ app: true, body: [] }).page.timelineTurnPollWanted(SK)).toBe(true);
    expect(openPage({ app: true, body: ["phone"] }).page.timelineTurnPollWanted(SK)).toBe(false);
    expect(openPage({ app: false, body: [] }).page.timelineTurnPollWanted("")).toBe(false);
  });

  it("a skipped poll is read back with the strip", async () => {
    const { page } = openPage({ app: true, body: ["phone"] });
    page.watchBottomStripForReload();
    expect(page.timelineTurnPollWanted(SK)).toBe(false);
    document.body.classList.remove("phone");
    await settle();
    expect(calls).toContain("anatomy.session");
  });

  it("both polls (run start, run end) ask before they read", () => {
    for (const marker of [
      "// Poll anatomy API shortly after run starts",
      "// Poll anatomy API after turn completes",
    ]) {
      const at = APP.indexOf(marker);
      expect(at).toBeGreaterThan(0);
      const block = APP.slice(at, APP.indexOf("context-anatomy", at));
      expect({ marker, asks: /if \(timelineTurnPollWanted\(sk\)\)/.test(block) }).toEqual({
        marker,
        asks: true,
      });
    }
  });

  it("the page installs the strip watcher", () => {
    expect(APP).toMatch(/^\s+watchBottomStripForReload\(\);$/m);
  });
});
