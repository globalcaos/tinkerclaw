/**
 * Runs the real background.js: which page loads of a shared tab go on, and what the relay hears.
 * The page loads themselves are modelled in fake-chrome.test-support.ts, `load()`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  click,
  command,
  type FakeChrome,
  loadBackground,
  makeFakeChrome,
  online,
  type PageLoad,
  settle,
  share,
} from "./fake-chrome.test-support.js";

const HERE = "https://es.shop.example/item";
const SAME_SITE = "https://www.shop.example/basket";
const ELSEWHERE = "https://bank.example/login";
const PAGE_CODE = "https://es.shop.example/app.js";
const REFUSED =
  /cross-site navigation is disabled .*current=es\.shop\.example, requested=bank\.example/;

let unload: (() => void) | undefined;
afterEach(() => {
  unload?.();
  unload = undefined;
});

async function start(prepare: (fake: FakeChrome) => void = () => {}): Promise<FakeChrome> {
  const fake = makeFakeChrome({}, { tinkerGroupRestoreUntil: Date.now() - 1 });
  online(fake);
  fake.urls.set(7, HERE);
  prepare(fake);
  ({ unload } = await loadBackground(fake));
  return fake;
}

/** Tab 7, shared, showing HERE. As Playwright does, the relay has switched Runtime on. */
async function sharedTab(prepare?: (fake: FakeChrome) => void) {
  const fake = await start(prepare);
  await share(fake, 7);
  await command(fake, "Runtime.enable");
  await settle(60);
  return fake;
}

/** The relay runs a script that makes the page load something. Returns what the relay hears. */
async function script(fake: FakeChrome, load: PageLoad, answer?: Promise<unknown>) {
  fake.scripts.set("a script", () => {
    void fake.load(7, load);
    return answer;
  });
  return await command(fake, "Runtime.evaluate", { expression: "a script" });
}

/** The last answer the relay got to a command. */
function lastAnswer(fake: FakeChrome) {
  type Answer = { id?: number; result?: unknown; error?: string };
  return (fake.sockets.at(-1)!.sent as Answer[]).findLast(({ id }) => id !== undefined);
}

/** Events of this name the relay got. */
function heard(fake: FakeChrome, name: string) {
  type Params = { requestId?: string; sessionId?: string };
  type Message = { method?: string; params?: { method?: string; params?: Params } };
  return (fake.sockets.at(-1)!.sent as Message[])
    .filter(({ method, params }) => method === "forwardCDPEvent" && params?.method === name)
    .map(({ params }) => params!.params!);
}

/** What Chrome was sent with each command of this name. */
const sent = (fake: FakeChrome, name: string) =>
  fake.commands.filter(({ method }) => method === name).map(({ params }) => params);

/** Chrome tells that the page asks for another one, but no load follows. */
const asks = (fake: FakeChrome, params: object) =>
  fake.fire("debugger.onEvent", { tabId: 7 }, "Page.frameRequestedNavigation", {
    frameId: "target-7",
    reason: "formSubmissionGet",
    disposition: "currentTab",
    ...params,
  });

/** Chrome shows a dialog of the page, and it is closed. "beforeunload" asks whether to leave the page. */
function dialog(fake: FakeChrome, type: string, result: boolean) {
  fake.fire("debugger.onEvent", { tabId: 7 }, "Page.javascriptDialogOpening", { type });
  fake.fire("debugger.onEvent", { tabId: 7 }, "Page.javascriptDialogClosed", { result });
}

/** The debugger is off for a moment, for example because the user looked at the tab with DevTools. */
async function comesBack(fake: FakeChrome) {
  fake.fire("debugger.onDetach", { tabId: 7 }, "replaced_with_devtools");
  await settle(1000);
  expect(fake.debugged.has(7)).toBe(true);
}

/** What Chrome answers to one command, instead of what the stand-in would. */
function chromeAnswers(fake: FakeChrome, name: string, answer: () => unknown) {
  const others = fake.answers.get("debugger.sendCommand")!;
  fake.answers.set("debugger.sendCommand", (debuggee, method, params) =>
    method === name ? answer() : others(debuggee, method, params),
  );
}

const wasShared = (fake: FakeChrome) => ({
  debuggerOnTab: fake.debugged.has(7),
  saved: fake.session.tinkerSharedTabs,
});

// How Chrome reports each way: a stack begins (last entry) with the code that ran first.
const WAYS: Array<[string, Omit<PageLoad, "to">]> = [
  ["location", { reason: "scriptInitiated", stack: [""] }],
  ["a link it clicks", { reason: "anchorClick", stack: [""] }],
  ["a function of the page", { reason: "scriptInitiated", stack: [PAGE_CODE, ""] }],
  ["a script of Puppeteer", { reason: "scriptInitiated", stack: ["pptr:evaluate;run"] }],
  ["a form", { reason: "formSubmissionPost", startsAfterMs: 3 }],
];
const FORM = WAYS.at(-1)![1];

describe("a relay script that asks for another page", () => {
  it.each(WAYS)("cannot leave the site with %s, and is told so", async (_way, how) => {
    const fake = await sharedTab();
    const answer = await script(fake, { ...how, to: ELSEWHERE });
    expect(answer?.error).toMatch(REFUSED);
    expect(answer?.result).toBeUndefined();
    await settle(100);
    expect(fake.urls.get(7)).toBe(HERE);
    expect(wasShared(fake)).toEqual({ debuggerOnTab: true, saved: [7] });
  });

  it.each(WAYS)("still moves inside the site with %s", async (_way, how) => {
    const fake = await sharedTab();
    const answer = await script(fake, { ...how, to: SAME_SITE });
    await settle(100);
    expect(answer).toBeDefined();
    expect(answer?.error).toBeUndefined();
    expect(fake.urls.get(7)).toBe(SAME_SITE);
    // The site may not work for long without its own service worker.
    expect(sent(fake, "Network.setBypassServiceWorker").at(-1)).toEqual({ bypass: false });
  });

  it("cannot leave with a form whose address Chrome changes on the way", async () => {
    const fake = await sharedTab();
    const askedAs = `${ELSEWHERE.replace("https:", "http:")}#top`;
    expect((await script(fake, { ...FORM, to: ELSEWHERE, askedAs }))?.error).toMatch(REFUSED);
    await settle(100);
    expect(fake.urls.get(7)).toBe(HERE);
  });

  // Chrome keeps a script back while a page loads, and runs it in the new page.
  it.each(WAYS)("cannot leave with %s when it was sent during a load", async (_way, how) => {
    const fake = await sharedTab();
    void fake.load(7, { reason: "anchorClick", to: SAME_SITE, takesMs: 20 });
    await settle();
    await script(fake, { ...how, to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(HERE);
    await settle(100);
    expect(lastAnswer(fake)?.error).toMatch(/requested=bank\.example/);
    await fake.load(7, { ...WAYS[0][1], to: ELSEWHERE }); // a timer it left there
    expect(fake.urls.get(7)).toBe(SAME_SITE);
  });

  it("cannot leave with the second page it asks for, after the first one was refused", async () => {
    const fake = await sharedTab();
    fake.scripts.set("0", () => new Promise((done) => setTimeout(done, 5))); // it still runs
    fake.scripts.set("two forms", () => {
      asks(fake, { url: ELSEWHERE }); // the second one takes its place
      setTimeout(() => void fake.load(7, { ...FORM, to: `${ELSEWHERE}/again` }), 2);
      return new Promise((done) => setTimeout(done, 3));
    });
    await command(fake, "Runtime.evaluate", { expression: "two forms" });
    await settle(100);
    expect(lastAnswer(fake)?.error).toMatch(REFUSED);
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it.each(WAYS)("cannot leave with %s at its end, after it waited", async (_way, how) => {
    const fake = await sharedTab();
    const end = (done: (answer: unknown) => void) => {
      void fake.load(7, { ...how, to: ELSEWHERE, startsAfterMs: 3 });
      done("its answer");
    };
    fake.scripts.set("wait", () => new Promise((done) => setTimeout(end, 1000, done)));
    await command(fake, "Runtime.evaluate", { expression: "wait" });
    await settle(1100);
    expect(lastAnswer(fake)?.error).toMatch(REFUSED);
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it.each([
    ["the page got a no to a question", "confirm", false],
    ["the page asked whether to leave it, and got a yes", "beforeunload", true],
  ])("cannot leave with a form that starts after %s", async (_what, type, result) => {
    const fake = await sharedTab();
    fake.scripts.set("a form", () => {
      void fake.load(7, { ...FORM, to: ELSEWHERE });
      dialog(fake, type, result);
    });
    expect((await command(fake, "Runtime.evaluate", { expression: "a form" }))?.error).toMatch(
      REFUSED,
    );
    await settle(100);
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it("hears nothing about a page that others asked for", async () => {
    const fake = await sharedTab();
    fake.scripts.set("wait", () => new Promise((done) => setTimeout(done, 1000, "its answer")));
    await command(fake, "Runtime.evaluate", { expression: "wait" });
    asks(fake, { url: ELSEWHERE }); // long before the end of the first script, and before the second
    expect((await command(fake, "Runtime.evaluate", { expression: "1" }))?.error).toBeUndefined();
    await settle(1000);
    expect(lastAnswer(fake)?.result).toBe("its answer");
  });

  const PAUSED = ["", PAGE_CODE]; // a stack begins with the code that the debugger paused
  it.each<[string, string, Record<string, string>, string[]]>([
    ["when it names itself", "Runtime.evaluate", { expression: "1 //# sourceURL=a.js" }, ["a.js"]],
    ["when it was compiled with a name", "Runtime.runScript", { scriptId: "1" }, ["compiled.js"]],
    ["in a paused page", "Debugger.evaluateOnCallFrame", { expression: "1" }, PAUSED],
    ["in a paused page, sent as usual", "Runtime.evaluate", { expression: "1" }, PAUSED],
    ["in a document it writes", "Page.setDocumentContent", { html: "<script>1" }, [HERE]],
  ])("cannot pass for code of the page %s", async (when, method, params, stack) => {
    const fake = await sharedTab();
    const [code] = Object.values(params);
    const load = { reason: "scriptInitiated", stack, to: ELSEWHERE };
    fake.scripts.set(code, () => void fake.load(7, load));
    await command(fake, "Runtime.compileScript", { expression: code, sourceURL: "compiled.js" });
    if (when.startsWith("in a paused page")) {
      fake.fire("debugger.onEvent", { tabId: 7 }, "Debugger.paused", {});
    }
    expect((await command(fake, method, params))?.error).toMatch(REFUSED);
    await settle(100);
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it("cannot make Chrome say less about who starts a load", async () => {
    const fake = await sharedTab();
    const method = "Runtime.setMaxCallStackSizeToCapture";
    expect((await command(fake, method, { size: 0 }))?.error).toMatch(/cannot shorten/);
    expect(sent(fake, method)).toEqual([]);
  });

  it("hears the reason through Playwright, which hides the text of a command that failed", async () => {
    const fake = await sharedTab();
    fake.scripts.set("a function", () => void fake.load(7, { ...WAYS[0][1], to: ELSEWHERE }));
    const answer = await command(fake, "Runtime.callFunctionOn", {
      functionDeclaration: "a function",
    });
    const { exceptionDetails } = answer?.result as {
      exceptionDetails: { exception: { description: string } };
    };
    expect(exceptionDetails.exception.description).toMatch(REFUSED);
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it("gets the error at once, also when it goes on to wait for something", async () => {
    const fake = await sharedTab();
    const answer = await script(fake, { ...WAYS[0][1], to: ELSEWHERE }, new Promise(() => {}));
    expect(answer?.error).toMatch(REFUSED);
  });

  it("is the only one to get the error, not a script that waits for something else", async () => {
    const fake = await sharedTab();
    fake.scripts.set("wait", () => new Promise(() => {}));
    await command(fake, "Runtime.evaluate", { expression: "wait" });
    await script(fake, { ...WAYS[0][1], to: ELSEWHERE });
    await settle(100);
    const answers = fake.sockets.at(-1)!.sent as Array<{ error?: string }>;
    expect(answers.filter(({ error }) => error)).toHaveLength(1);
  });

  it("gets its answer when Chrome does not answer the command that follows every script", async () => {
    const fake = await sharedTab();
    fake.scripts.set("0", () => new Promise(() => {}));
    fake.scripts.set("a script", () => "its answer");
    await command(fake, "Runtime.evaluate", { expression: "a script" });
    await settle(1000);
    expect(lastAnswer(fake)?.result).toBe("its answer");
  });

  it("gets the error when the news of its jump comes after its own answer", async () => {
    const fake = await sharedTab();
    fake.scripts.set("a script", () => {
      setTimeout(() => void fake.load(7, { ...WAYS[0][1], to: ELSEWHERE }), 2);
      return { result: { type: "undefined" } };
    });
    // Chrome answers the next command after it has sent that news.
    fake.scripts.set("0", () => new Promise((done) => setTimeout(done, 5)));
    await command(fake, "Runtime.evaluate", { expression: "a script" });
    await settle(10);
    expect(lastAnswer(fake)?.error).toMatch(REFUSED);
  });

  it.each<[string, Omit<PageLoad, "to">]>([
    ["a timer", { reason: "scriptInitiated", stack: [""] }],
    ["a timer in code with a name", { reason: "scriptInitiated", stack: ["later.js"] }],
    ["a refresh tag", { reason: "metaTagRefresh", stack: [""] }],
  ])("cannot leave the site later with %s it left behind", async (_way, how) => {
    const fake = await sharedTab();
    // As Playwright sends it: the code is an argument of the function that runs it.
    const params = { functionDeclaration: "run", arguments: [{ value: "//# sourceURL=later.js" }] };
    expect((await command(fake, "Runtime.callFunctionOn", params))?.error).toBeUndefined();
    await settle(50);
    await fake.load(7, { ...how, to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it("is told when it leaves later, if it is still waiting for its answer", async () => {
    const fake = await sharedTab();
    fake.scripts.set("wait, then jump", () => new Promise(() => {}));
    await command(fake, "Runtime.evaluate", { expression: "wait, then jump" });
    await settle(50);
    await fake.load(7, { reason: "scriptInitiated", stack: [""], to: ELSEWHERE });
    await settle();
    expect(lastAnswer(fake)?.error).toMatch(REFUSED);
  });

  it("cannot leave the site through a page of the site that redirects away", async () => {
    const fake = await sharedTab();
    await script(fake, { ...WAYS[0][1], to: SAME_SITE, redirectTo: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it("cannot leave through an empty page: the site before it still counts", async () => {
    const fake = await sharedTab();
    await script(fake, { ...WAYS[0][1], to: "about:blank" });
    expect(fake.urls.get(7)).toBe("about:blank");
    expect((await command(fake, "Page.navigate", { url: ELSEWHERE }))?.error).toMatch(REFUSED);
    expect((await script(fake, { ...WAYS[0][1], to: ELSEWHERE }))?.error).toMatch(REFUSED);
    expect(fake.urls.get(7)).toBe("about:blank");
    await comesBack(fake);
    expect((await command(fake, "Page.navigate", { url: ELSEWHERE }))?.error).toMatch(REFUSED);
    expect((await command(fake, "Page.navigate", { url: SAME_SITE }))?.error).toBeUndefined();
  });

  it.each([
    ["before Runtime is on", false],
    ["while the worker switches Runtime off and on again", true],
  ])("cannot leave %s, when Chrome reports only the last function", async (_when, wasOn) => {
    const fake = await (wasOn ? sharedTab() : start());
    await (wasOn ? command(fake, "Runtime.enable") : share(fake, 7));
    const load = { reason: "scriptInitiated", stack: [PAGE_CODE], to: ELSEWHERE };
    expect((await script(fake, load))?.error).toMatch(REFUSED);
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it("may open another site in a new tab", async () => {
    const fake = await sharedTab();
    fake.scripts.set("open", () => void asks(fake, { url: ELSEWHERE, disposition: "newTab" }));
    expect(
      (await command(fake, "Runtime.evaluate", { expression: "open" }))?.error,
    ).toBeUndefined();
  });

  it("may load any page in a frame inside the page", async () => {
    const fake = await sharedTab();
    const answer = await script(fake, { ...WAYS[0][1], to: ELSEWHERE, frameId: "a frame" });
    expect(answer?.error).toBeUndefined();
    expect(sent(fake, "Fetch.failRequest")).toEqual([]);
  });
});

describe("a page load nobody but the user or the page asks for", () => {
  const LINK: [string, Omit<PageLoad, "to">] = ["a click on a link", { reason: "anchorClick" }];
  const BUTTON: typeof LINK = [
    "a click on a button of the page",
    { reason: "scriptInitiated", stack: [PAGE_CODE] },
  ];

  it.each([LINK, BUTTON])("goes to another site: %s, in the middle of a script", async (_, how) => {
    const fake = await sharedTab();
    fake.scripts.set("0", () => new Promise(() => {})); // the script before it is not through yet
    await command(fake, "Runtime.evaluate", { expression: "a long one" });
    await fake.load(7, { ...how, to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
  });

  it.each<[string, (fake: FakeChrome) => unknown]>([
    ["goes on", (fake) => fake.fire("debugger.onEvent", { tabId: 7 }, "Debugger.resumed", {})],
    ["is gone", (fake) => fake.load(7, { to: SAME_SITE })],
    ["goes on because the relay left the debugger", (fake) => command(fake, "Debugger.disable")],
  ])("goes to another site when a page that the debugger paused %s", async (_what, ends) => {
    const fake = await sharedTab();
    fake.fire("debugger.onEvent", { tabId: 7 }, "Debugger.paused", {});
    await ends(fake);
    fake.scripts.set("0", () => new Promise(() => {}));
    await command(fake, "Runtime.evaluate", { expression: "a long one" });
    await fake.load(7, { ...BUTTON[1], to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
  });

  it.each<[string, Omit<PageLoad, "to">]>([
    LINK,
    BUTTON,
    ["a form", { reason: "formSubmissionGet" }],
    ["a typed address", {}],
  ])("goes to another site: %s, while a relay script waits", async (_way, how) => {
    const fake = await sharedTab();
    fake.scripts.set("wait", () => new Promise(() => {}));
    await command(fake, "Runtime.evaluate", { expression: "wait" });
    await fake.load(7, { ...how, to: ELSEWHERE });
    await settle(100);
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
    expect(lastAnswer(fake)?.error).toBeUndefined();
    expect(wasShared(fake).debuggerOnTab).toBe(true);
  });

  it("goes to another site with code without an address, when the relay ran none in this page", async () => {
    const fake = await sharedTab();
    await script(fake, { ...WAYS[0][1], to: SAME_SITE, takesMs: 20 });
    await settle(20); // the script stays behind in the old page
    await fake.load(7, { reason: "scriptInitiated", stack: [""], to: ELSEWHERE }); // a javascript: link
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
  });

  it("goes to a site that a script asked for in the page before", async () => {
    const fake = await sharedTab();
    fake.scripts.set("asks twice", () => {
      asks(fake, { url: ELSEWHERE }); // the second one takes its place
      void fake.load(7, { ...WAYS[0][1], to: SAME_SITE });
    });
    await command(fake, "Runtime.evaluate", { expression: "asks twice" });
    expect(fake.urls.get(7)).toBe(SAME_SITE);
    expect(sent(fake, "Network.setBypassServiceWorker").at(-1)).toEqual({ bypass: false });
    await fake.load(7, { reason: "formSubmissionGet", to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
  });

  it("goes to a site that a script asked for before, when that load never began", async () => {
    const fake = await sharedTab();
    fake.scripts.set("asks", () => void asks(fake, { url: ELSEWHERE }));
    await command(fake, "Runtime.evaluate", { expression: "asks" });
    await fake.load(7, { reason: "formSubmissionGet", to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
  });

  it("goes to an address that a script asked for before, when the user chose to stay then", async () => {
    const fake = await sharedTab();
    fake.scripts.set("asks", () => void asks(fake, { url: ELSEWHERE }));
    await command(fake, "Runtime.evaluate", { expression: "asks" });
    dialog(fake, "beforeunload", false);
    expect(sent(fake, "Network.setBypassServiceWorker").at(-1)).toEqual({ bypass: false });
    await fake.load(7, { to: ELSEWHERE }); // a bookmark
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
  });

  it("does not count as the user's when the relay sent code for every page to come", async () => {
    const fake = await sharedTab();
    await command(fake, "Page.addScriptToEvaluateOnNewDocument", { source: "jump()" });
    await fake.load(7, { reason: "anchorClick", to: SAME_SITE });
    await fake.load(7, { reason: "scriptInitiated", stack: [""], to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(SAME_SITE);
  });
});

describe("a page that Chrome does not hold", () => {
  it.each(WAYS)("is held after all when a script asks for it with %s", async (_way, how) => {
    const fake = await sharedTab();
    const answer = await script(fake, { ...how, to: ELSEWHERE, from: "service worker" });
    expect(answer?.error).toMatch(REFUSED);
    await settle(100);
    expect(fake.urls.get(7)).toBe(HERE);
    expect(sent(fake, "Page.stopLoading")).toEqual([]);
    // After that the service worker of the page itself answers again.
    const bypasses = [{ bypass: true }, { bypass: false }];
    expect(sent(fake, "Network.setBypassServiceWorker")).toEqual(bypasses);
  });

  it("is held after all when a script asks for it after a pause", async () => {
    const fake = await sharedTab();
    fake.scripts.set("wait, then jump", () => new Promise(() => {}));
    await command(fake, "Runtime.evaluate", { expression: "wait, then jump" });
    await settle(50);
    await fake.load(7, { ...WAYS[0][1], to: ELSEWHERE, from: "service worker" });
    await settle(100);
    expect(lastAnswer(fake)?.error).toMatch(REFUSED);
    expect(fake.urls.get(7)).toBe(HERE);
    expect(sent(fake, "Page.stopLoading")).toEqual([]);
  });

  it("is held after all when a script of an earlier session of the debugger ends meanwhile", async () => {
    const fake = await sharedTab();
    let end = () => {};
    const ends = new Promise<void>((done) => (end = done));
    fake.scripts.set("an earlier one", () => ends);
    fake.scripts.set("wait, then jump", () => new Promise(() => {}));
    await command(fake, "Runtime.evaluate", { expression: "an earlier one" });
    await comesBack(fake);
    await command(fake, "Runtime.evaluate", { expression: "wait, then jump" });
    end();
    await settle(50);
    await fake.load(7, { ...WAYS[0][1], to: ELSEWHERE, from: "service worker" });
    await settle(100);
    expect(fake.urls.get(7)).toBe(HERE);
    expect(sent(fake, "Page.stopLoading")).toEqual([]);
  });

  it.each(WAYS)(
    "is held after all when the site sends a script on to it: %s",
    async (_way, how) => {
      const fake = await sharedTab();
      const through = { to: SAME_SITE, redirectTo: ELSEWHERE, from: "service worker" } as const;
      await script(fake, { ...how, ...through });
      await settle(100);
      expect(fake.urls.get(7)).toBe(HERE);
      expect(sent(fake, "Page.stopLoading")).toEqual([]);
      expect(sent(fake, "Network.setBypassServiceWorker").at(-1)).toEqual({ bypass: false });
    },
  );

  it("does not keep service workers out for an address that opens no page", async () => {
    const fake = await sharedTab();
    fake.scripts.set("asks", () => void asks(fake, { url: "mailto:shop@shop.example" }));
    await command(fake, "Runtime.evaluate", { expression: "asks" });
    const bypasses = [{ bypass: true }, { bypass: false }];
    expect(sent(fake, "Network.setBypassServiceWorker")).toEqual(bypasses);
  });

  /** A script left a timer behind. It fires when nobody bypasses service workers. */
  async function later(takesMs: number) {
    const fake = await sharedTab();
    await command(fake, "Runtime.evaluate", { expression: "1" });
    await settle(50);
    void fake.load(7, { ...WAYS[0][1], to: ELSEWHERE, from: "service worker", takesMs });
    await settle(100);
    return fake;
  }

  it("is stopped when a service worker answers it later", async () => {
    const fake = await later(20);
    expect(fake.urls.get(7)).toBe(HERE);
    expect(wasShared(fake)).toEqual({ debuggerOnTab: true, saved: [7] });
  });

  it("ends the share when the stop comes too late", async () => {
    const fake = await later(1);
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
    expect(wasShared(fake)).toEqual({ debuggerOnTab: false, saved: [] });
    expect(heard(fake, "Target.detachedFromTarget")).toHaveLength(1);
  });

  it("shows the relay nothing when it got through, even before the share has ended", async () => {
    const fake = await sharedTab();
    fake.answers.set("tabs.ungroup", () => new Promise(() => {})); // the end of the share waits for it
    fake.scripts.set("read the page", () => "what the other site shows");
    const read = () => command(fake, "Runtime.evaluate", { expression: "read the page" });
    const picture = () => new Promise((done) => setTimeout(done, 10, "of the other site"));
    chromeAnswers(fake, "Page.captureScreenshot", picture);
    void fake.load(7, { ...WAYS[0][1], to: ELSEWHERE, from: "service worker", takesMs: 1 });
    await settle();
    await read(); // Chrome keeps it back until the page is there
    await command(fake, "Page.captureScreenshot");
    const before = fake.sockets.at(-1)!.sent.length;
    await settle(50);
    fake.fire("debugger.onEvent", { tabId: 7 }, "Runtime.consoleAPICalled", {});
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
    type Message = { method?: string; error?: string };
    const heardSince = (fake.sockets.at(-1)!.sent.slice(before) as Message[]).filter(
      ({ method }) => method !== "extLog",
    );
    const gone = { error: "Tinkerclaw: this tab is no longer shared." };
    expect(heardSince).toEqual([expect.objectContaining(gone), expect.objectContaining(gone)]);
    expect((await read())?.error).toMatch(/not attached/);
  });

  // Chrome tells that the tab starts to move right before it answers for a script that went back.
  const BACK: PageLoad = { to: ELSEWHERE, from: "history cache" };

  it.each([
    ["a moment later", 20],
    ["at once", 0],
  ])("is stopped when a script goes back to a page that is there %s", async (_when, takesMs) => {
    const fake = await sharedTab();
    expect((await script(fake, { ...BACK, takesMs }))?.error).toMatch(REFUSED);
    await settle(100);
    expect(fake.urls.get(7)).toBe(HERE);
    expect(wasShared(fake)).toEqual({ debuggerOnTab: true, saved: [7] });
    expect(sent(fake, "Page.stopLoading")).toHaveLength(1);
  });

  it("ends the share when a script goes back to another site and the stop comes too late", async () => {
    const fake = await sharedTab();
    chromeAnswers(fake, "Page.stopLoading", () => Promise.resolve({})); // the page is about to show
    expect((await script(fake, BACK))?.error).toMatch(REFUSED);
    await settle(100);
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
    expect(wasShared(fake)).toEqual({ debuggerOnTab: false, saved: [] });
  });

  it.each<[string, PageLoad]>([
    ["another site", { to: ELSEWHERE, from: "history" }],
    ["one of an earlier session", { to: ELSEWHERE, from: "earlier session" }],
    ["a page that redirects there", { to: SAME_SITE, redirectTo: ELSEWHERE, from: "history" }],
  ])("is refused when a script goes back to %s and Chrome loads it again", async (_what, load) => {
    const fake = await sharedTab();
    await command(fake, "Runtime.evaluate", { expression: "history.back()" });
    await fake.load(7, load);
    expect(fake.urls.get(7)).toBe(HERE);
    expect(sent(fake, "Fetch.failRequest")).toHaveLength(1);
  });

  /** Runs a script that waits a second, and then does this at its end. */
  async function waits(fake: FakeChrome, atItsEnd: () => void) {
    const end = (done: (answer: unknown) => void) => {
      atItsEnd();
      done("its answer");
    };
    fake.scripts.set("wait", () => new Promise((done) => setTimeout(end, 1000, done)));
    await command(fake, "Runtime.evaluate", { expression: "wait" });
    await settle(1100);
  }

  it.each([
    ["before", 0],
    ["after", 2],
  ])("is stopped when a script goes back at its end, told right %s it", async (_when, ms) => {
    const fake = await sharedTab();
    const back = () => void fake.load(7, BACK);
    await waits(fake, () => (ms ? setTimeout(back, ms) : back()));
    expect(fake.urls.get(7)).toBe(HERE);
    expect(wasShared(fake).debuggerOnTab).toBe(true);
  });

  it("is the fault of the script that went back, not of others, and not of the next page", async () => {
    const fake = await sharedTab();
    fake.scripts.set("wait for something else", () => new Promise(() => {}));
    await command(fake, "Runtime.evaluate", { expression: "wait for something else" });
    await waits(fake, () => void fake.load(7, BACK));
    expect(lastAnswer(fake)?.error).toMatch(REFUSED);
    const answers = fake.sockets.at(-1)!.sent as Array<{ error?: string }>;
    expect(answers.filter(({ error }) => error)).toHaveLength(1);
    await fake.load(7, { reason: "anchorClick", to: ELSEWHERE });
    await settle();
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
    expect(wasShared(fake).debuggerOnTab).toBe(true);
  });

  // The script may have called history.back() and then gone on to wait. Or the user went back.
  it.each<[string, string, PageLoad]>([
    ["ends the share", "another site", { to: ELSEWHERE, from: "history cache" }],
    ["ends the share", "a page that redirects there", { to: SAME_SITE, redirectTo: ELSEWHERE }],
    ["ends the share", "another site that is down", { to: ELSEWHERE, warning: true }],
    ["changes nothing", "a page of the site", { to: SAME_SITE, from: "history cache" }],
  ])("%s when the tab goes back while a script waits: to %s", async (what, _where, load) => {
    const fake = await sharedTab();
    fake.scripts.set("wait", () => new Promise(() => {}));
    await command(fake, "Runtime.evaluate", { expression: "wait" });
    await settle(1000);
    void fake.load(7, { from: "history", ...load });
    await settle(100);
    expect(fake.urls.get(7)).toBe(load.redirectTo ?? load.to);
    expect(wasShared(fake).saved).toEqual(what === "changes nothing" ? [7] : []);
  });

  it("is not asked for when the relay itself goes back to another site", async () => {
    const fake = await sharedTab();
    const entries = [ELSEWHERE, SAME_SITE, HERE].map((url, id) => ({ id, url }));
    chromeAnswers(fake, "Page.getNavigationHistory", () => Promise.resolve({ entries }));
    const go = (entryId: number) => command(fake, "Page.navigateToHistoryEntry", { entryId });
    expect((await go(0))?.error).toMatch(REFUSED);
    expect((await go(1))?.error).toBeUndefined();
    expect(sent(fake, "Page.navigateToHistoryEntry")).toEqual([{ entryId: 1 }]);
  });

  it.each([
    ["", false],
    [", also when the debugger was off for a moment", true],
  ])("goes on when a script goes back to the site the user shared%s", async (_when, wasOff) => {
    const fake = await sharedTab();
    await fake.load(7, { reason: "anchorClick", to: ELSEWHERE }); // the agent clicked a link
    if (wasOff) {
      await comesBack(fake);
    }
    await command(fake, "Runtime.evaluate", { expression: "history.back()" });
    void fake.load(7, { to: HERE, from: "history cache" });
    await settle(100);
    expect(fake.urls.get(7)).toBe(HERE);
    expect(wasShared(fake).debuggerOnTab).toBe(true);
  });

  const lost = () => new Promise((_, fail) => setTimeout(fail, 1000, new Error("page is gone")));
  it.each<[string, () => unknown]>([
    ["a second after a script", () => "its answer"],
    ["when a script that waited has just lost its page", lost],
  ])("goes on when the user goes back %s", async (_when, answer) => {
    const fake = await sharedTab();
    fake.scripts.set("a script", answer);
    await command(fake, "Runtime.evaluate", { expression: "a script" });
    await settle(1002);
    void fake.load(7, { to: ELSEWHERE, from: "history cache" });
    await settle(100);
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
    expect(wasShared(fake).debuggerOnTab).toBe(true);
  });
});

describe("a page load that waits while Chrome shows a warning", () => {
  const BAD = "https://old.example/start#top"; // its certificate has run out
  const works = async (fake: FakeChrome) =>
    (await command(fake, "Runtime.evaluate", { expression: "1" }))?.error === undefined;

  /** Tab 7, shared, showing a warning in place of BAD. `shown()` are the pages it showed after that. */
  async function warned() {
    const fake = await sharedTab();
    await fake.load(7, { reason: "anchorClick", to: BAD, warning: true });
    expect(await works(fake)).toBe(false);
    const { mock } = vi.spyOn(fake.urls, "set");
    return { fake, shown: () => mock.calls.map(([, url]) => url) };
  }

  it("goes on when the user goes on from the warning, and the share comes back", async () => {
    const { fake, shown } = await warned();
    void fake.load(7, { to: BAD });
    await settle(100);
    // Nothing in between: an empty page that this extension opened would have all its rights.
    expect(shown()).toEqual([BAD]);
    await settle(1000);
    expect(await works(fake)).toBe(true);
    expect(wasShared(fake)).toEqual({ debuggerOnTab: true, saved: [7] });
    // The relay hears that the first session is over. Playwright takes no tab twice.
    const sessions = (name: string) => heard(fake, name).map(({ sessionId }) => sessionId);
    const [first, ...later] = sessions("Target.attachedToTarget");
    expect(later).toHaveLength(1);
    expect(sessions("Target.detachedFromTarget")).toEqual([first]);
  });

  it("goes on a second later when Chrome does not open its own page the first time", async () => {
    const { fake, shown } = await warned();
    const opens = fake.answers.get("tabs.update")!;
    fake.answers.set("tabs.update", () => {
      fake.answers.set("tabs.update", opens);
      return Promise.resolve({ id: 7 });
    });
    void fake.load(7, { to: BAD });
    await settle(1100);
    expect(shown()).toEqual([BAD]);
  });

  it("goes on in a tab that was unshared meanwhile, and the debugger leaves it", async () => {
    const { fake, shown } = await warned();
    click(fake, 7);
    await settle();
    expect(wasShared(fake)).toEqual({ debuggerOnTab: true, saved: [] }); // Chrome refused that too
    void fake.load(7, { to: BAD });
    await settle(5000);
    expect(shown()).toEqual([BAD]);
    expect(wasShared(fake)).toEqual({ debuggerOnTab: false, saved: [] });
  });

  it("goes to the address that was asked for last", async () => {
    const { fake, shown } = await warned();
    void fake.load(7, { to: BAD });
    void fake.load(7, { to: SAME_SITE });
    await settle(5100);
    expect(shown()).toEqual([SAME_SITE]);
    expect(await works(fake)).toBe(true);
  });

  it("does not take the tab to a page that was meant for a frame", async () => {
    const { fake, shown } = await warned();
    void fake.load(7, { to: ELSEWHERE, frameId: "a frame" });
    await settle(5000);
    expect(shown()).toEqual([]);
  });

  describe("in a Chrome that lets extensions into its own pages", () => {
    it("goes on too, a little later", async () => {
      const { fake, shown } = await warned();
      fake.seesChromePages = true;
      void fake.load(7, { to: BAD });
      await settle(100);
      expect(shown()).toEqual(["chrome://version/", BAD]);
      await settle(1000);
      expect(await works(fake)).toBe(true);
      // From here on a detach is a detach again.
      fake.fire("debugger.onDetach", { tabId: 7 }, "target_closed");
      await settle(5000);
      expect(fake.urls.get(7)).toBe(BAD);
      expect(wasShared(fake)).toEqual({ debuggerOnTab: false, saved: [] });
    });

    it("does not share the tab again when the user ends the debugging meanwhile", async () => {
      const { fake, shown } = await warned();
      fake.seesChromePages = true;
      void fake.load(7, { to: BAD });
      await settle(1);
      fake.fire("debugger.onDetach", { tabId: 7 }, "canceled_by_user");
      await settle(5000);
      expect(shown()).toEqual([BAD]);
      expect(wasShared(fake)).toEqual({ debuggerOnTab: false, saved: [] });
    });
  });
});

describe("the relay's own use of what the guard needs", () => {
  const away = { ...WAYS[0][1], to: ELSEWHERE };

  it("still decides about the loads it asked to hold", async () => {
    const fake = await sharedTab();
    const urlPattern = "https://*.shop.example/bas?et";
    await command(fake, "Fetch.enable", { patterns: [{ urlPattern }] });
    for (const verdict of ["Fetch.failRequest", "Fetch.continueRequest"]) {
      void fake.load(7, { reason: "anchorClick", to: SAME_SITE });
      await settle(100);
      expect(fake.urls.get(7), "the load waits for the relay").toBe(HERE);
      await command(fake, verdict, {
        requestId: heard(fake, "Fetch.requestPaused").at(-1)!.requestId,
      });
      expect(fake.urls.get(7)).toBe(verdict === "Fetch.failRequest" ? HERE : SAME_SITE);
    }
    expect(heard(fake, "Fetch.requestPaused")).toHaveLength(2);
  });

  it.each([
    ["every request", undefined],
    ["images only", [{ urlPattern: "*.png" }]],
  ])("does not decide about a load the guard refuses, when it holds %s", async (_, patterns) => {
    const fake = await sharedTab();
    await command(fake, "Fetch.enable", { patterns });
    expect((await script(fake, away))?.error).toMatch(REFUSED);
    expect(heard(fake, "Fetch.requestPaused")).toHaveLength(0);
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it("is not asked about loads when Chrome refused to hold them for it", async () => {
    const fake = await sharedTab();
    chromeAnswers(fake, "Fetch.enable", () => Promise.reject(new Error("Invalid pattern")));
    expect((await command(fake, "Fetch.enable"))?.error).toMatch("Invalid pattern");
    await fake.load(7, { reason: "anchorClick", to: SAME_SITE });
    expect(fake.urls.get(7)).toBe(SAME_SITE);
  });

  it("is not asked about loads it did not want to hold", async () => {
    const fake = await sharedTab();
    for (const pattern of [
      { urlPattern: "*.png" },
      { resourceType: "Image" },
      { requestStage: "Response" },
      { urlPattern: "https://www.shop.example/\\*" },
    ]) {
      await command(fake, "Fetch.enable", { patterns: [pattern] });
      await fake.load(7, { reason: "anchorClick", to: HERE });
      await fake.load(7, { reason: "anchorClick", to: SAME_SITE });
      expect(fake.urls.get(7), JSON.stringify(pattern)).toBe(SAME_SITE);
    }
    expect(heard(fake, "Fetch.requestPaused")).toHaveLength(0);
  });

  it("gets every other request that is held: only the relay can have asked for that", async () => {
    const fake = await sharedTab();
    await command(fake, "Fetch.enable", { patterns: [{ urlPattern: "*.png" }] });
    const held = { requestId: "a request", request: { url: SAME_SITE } };
    for (const more of [
      { resourceType: "Document", responseStatusCode: 200 },
      { resourceType: "Document", responseErrorReason: "Failed" },
      { resourceType: "Image" },
    ]) {
      fake.fire("debugger.onEvent", { tabId: 7 }, "Fetch.requestPaused", { ...held, ...more });
    }
    expect(heard(fake, "Fetch.requestPaused")).toHaveLength(3);
    expect(sent(fake, "Fetch.continueRequest")).toEqual([]);
  });

  it("cannot switch the guard off, and lets go what it held when it stops holding", async () => {
    const fake = await sharedTab();
    await command(fake, "Fetch.enable");
    void fake.load(7, { reason: "anchorClick", to: SAME_SITE });
    await settle();
    expect(fake.urls.get(7)).toBe(HERE);
    await command(fake, "Fetch.disable");
    expect(fake.urls.get(7)).toBe(SAME_SITE);

    for (const method of ["Network.disable", "Page.disable"]) {
      expect((await command(fake, method))?.error).toBeUndefined();
    }
    for (const [, how] of WAYS) {
      await script(fake, { ...how, to: ELSEWHERE });
      await settle(100);
      expect(fake.urls.get(7)).toBe(SAME_SITE);
    }
    expect(wasShared(fake).debuggerOnTab).toBe(true);
  });

  it.each([
    ["it says so", "Network.setBypassServiceWorker", { bypass: false }],
    ["it wants nothing of the network any more", "Network.disable", {}],
  ])("keeps service workers out for the relay until %s", async (_when, method, params) => {
    const fake = await sharedTab();
    const bypasses = () => sent(fake, "Network.setBypassServiceWorker");
    await command(fake, "Network.setBypassServiceWorker", { bypass: true });
    await command(fake, "Runtime.evaluate", { expression: "1" });
    expect(bypasses()).toEqual([{ bypass: true }]);
    await command(fake, method, params);
    expect(bypasses()).toEqual([{ bypass: true }, { bypass: false }]);
  });

  it("makes Chrome keep the answers of the page only while it asked for network events", async () => {
    const fake = await sharedTab();
    const lastSizes = () => sent(fake, "Network.enable").at(-1);
    const nothing = { maxTotalBufferSize: 0, maxResourceBufferSize: 0 };
    expect(lastSizes()).toEqual(nothing);
    await command(fake, "Network.enable", { maxTotalBufferSize: 5_000_000 });
    expect(lastSizes()).toEqual({ maxTotalBufferSize: 5_000_000 });
    await command(fake, "Network.disable");
    expect(lastSizes()).toEqual(nothing);
  });

  it("hears network events only while it asked for them", async () => {
    const fake = await sharedTab();
    const load = async () => {
      await fake.load(7, { reason: "anchorClick", to: SAME_SITE });
      return heard(fake, "Network.requestWillBeSent").length;
    };
    expect(await load()).toBe(0);
    await command(fake, "Network.enable");
    expect(await load()).toBe(1);
    await command(fake, "Network.disable");
    expect(await load()).toBe(1);
    expect(heard(fake, "Page.frameNavigated")).toHaveLength(3);
  });
});

describe("when the guard is on", () => {
  it.each(["Page.enable", "Network.enable", "Fetch.enable", "Page.getFrameTree"])(
    "does not share a tab when Chrome refuses %s",
    async (refused) => {
      const fake = await start((f) =>
        chromeAnswers(f, refused, () => Promise.reject(new Error("not allowed"))),
      );
      await share(fake, 7);
      expect(wasShared(fake)).toEqual({ debuggerOnTab: false, saved: [] });
      expect(heard(fake, "Target.attachedToTarget")).toHaveLength(0);
    },
  );

  it.each(["debugger.attach", "Page.enable", "Fetch.enable"])(
    "runs nothing for the relay before that, when the debugger comes back by itself: %s",
    async (step) => {
      const fake = await sharedTab();
      const { sessionId } = heard(fake, "Target.attachedToTarget")[0];
      // Chrome has done this step, but its answer is not there yet.
      let answerNow = () => {};
      for (const api of ["debugger.attach", "debugger.sendCommand"]) {
        const chromes = fake.answers.get(api)!;
        fake.answers.set(api, (debuggee, method, params) => {
          const answer = chromes(debuggee, method, params);
          return step === api || step === method
            ? new Promise((done) => {
                answerNow = () => done(answer);
              })
            : answer;
        });
      }
      fake.fire("debugger.onDetach", { tabId: 7 }, undefined);
      await settle(1000);
      expect(wasShared(fake).debuggerOnTab).toBe(true);
      const code = { expression: "too early" };
      expect((await command(fake, "Runtime.evaluate", code, sessionId))?.error).toMatch(
        /not attached/,
      );
      answerNow();
      await settle();
      expect((await command(fake, "Runtime.evaluate", code))?.error).toBeUndefined();
      // The second one, and the "0" that follows every script.
      expect(sent(fake, "Runtime.evaluate")).toHaveLength(2);
    },
  );

  it("lets the pages of a tab load that an earlier worker left with the debugger on it", async () => {
    const fake = await start((f) => {
      const debuggee = { tabId: 7 };
      f.answers.get("debugger.attach")!(debuggee);
      f.answers.get("debugger.sendCommand")!(debuggee, "Fetch.enable", {});
    });
    await fake.load(7, { reason: "anchorClick", to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
  });

  it("still holds for code that an earlier share left in the page", async () => {
    const fake = await sharedTab();
    await command(fake, "Runtime.evaluate", { expression: "later() //# sourceURL=later.js" });
    click(fake, 7);
    await settle();
    expect(wasShared(fake).debuggerOnTab).toBe(false);
    await share(fake, 7);
    for (const stack of [[""], ["later.js"]]) {
      await fake.load(7, { reason: "scriptInitiated", stack, to: ELSEWHERE });
      expect(fake.urls.get(7)).toBe(HERE);
    }
  });

  it("still holds for code that comes back with a page from the history cache", async () => {
    const fake = await sharedTab();
    await fake.load(7, { reason: "anchorClick", to: SAME_SITE });
    void fake.load(7, { to: HERE, from: "history cache" });
    await settle(100);
    await fake.load(7, { reason: "scriptInitiated", stack: [""], to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(HERE);
  });

  it("is off again when the user unshares the tab", async () => {
    const fake = await sharedTab();
    click(fake, 7);
    await settle();
    await fake.load(7, { reason: "scriptInitiated", stack: [""], to: ELSEWHERE });
    expect(fake.urls.get(7)).toBe(ELSEWHERE);
  });
});
