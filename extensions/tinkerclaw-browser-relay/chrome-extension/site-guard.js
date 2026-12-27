/**
 * FORK: keeps the scripts of the relay from taking a shared tab to another site.
 *
 * background.js checks Page.navigate before it sends it. A script needs no such command: it sets
 * `location`, clicks a link, sends a form or goes back in history. Chrome does not ask first for
 * those, but it can hold a page load (Fetch.enable). So every page load of a shared tab waits here
 * until it is judged, and one to another site that a relay script started is refused: the tab stays
 * on its page, and the script gets an error.
 *
 * Whose load is it?
 * - Chrome reports the script stack of a load. Code of the page has an address there; code that came
 *   through the debugger has none, so a stack that begins without an address is the relay's.
 * - A form leaves in a later task, without a stack. It is the relay's when it was asked for while a
 *   relay script was running, or right before one that had waited was over.
 * - A step through history has no stack, and nobody asks for it. It is the relay's when it starts while
 *   a relay script runs or close to the end of one. While one waits, nobody can tell whose it is: the
 *   tab goes, but if it gets to another site, its share ends.
 * Clicks, typed addresses and the page's own scripts pass, to other sites too.
 */

const PAGE_LOADS = { urlPattern: "*", resourceType: "Document", requestStage: "Request" };
// The guard needs the events only. Without this, Chrome keeps up to 200 MB of answers for each tab.
const KEEP_NO_ANSWERS = { maxTotalBufferSize: 0, maxResourceBufferSize: 0 };
const RUNS_SCRIPT =
  /^(Runtime\.(evaluate|callFunctionOn|runScript)|Debugger\.evaluateOnCallFrame|Page\.setDocumentContent)$/;
// Playwright and plain clients give their code no address; Puppeteer calls it pptr:….
const RELAY_CODE = /^(pptr:|$)/;
// Chrome holds a load 1 to 3 ms after it reports it. One that is not held by then never will be: a
// service worker answers it. Stopping it is the second best way, because it can come too late.
const HELD_WITHIN_MS = 5;
// Nobody sees when a script that waited goes on, but most are over right after they asked for a page. So
// a page asked for this short before the end of one counts as its own. And history.back() can start to
// move the tab a moment after the script that called it is over.
const A_MOMENT_MS = 300;

// While Chrome shows a warning page (a bad certificate, a site without https), the debugger may do
// nothing in the tab. A load that is held then can neither go on nor be stopped.
const REFUSED_ON_WARNING = "Cannot attach to this target";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** An address without scheme and fragment: Chrome may change the scheme to https on the way. */
const bare = (url) =>
  String(url)
    .replace(/^https?:/i, "")
    .replace(/#[^]*/, "");

/** The names that code in these parameters gives itself. Chrome reports such a name as its address. */
function namesIn(value, key) {
  if (typeof value === "string") {
    const inCode = Array.from(value.matchAll(/[#@]\s+sourceURL=\s*(\S+)/g), (match) => match[1]);
    return key === "sourceURL" ? [value, ...inCode] : inCode;
  }
  return value && typeof value === "object"
    ? Object.entries(value).flatMap(([name, part]) => namesIn(part, name))
    : [];
}

/** Fetch.enable patterns: "*" is any text, "?" one character or none, "\" takes the next one as it is. */
function matches(pattern, text) {
  const source = pattern.replace(/\\?[^]/g, (part) => {
    if (part === "*") {
      return "[^]*";
    }
    return part === "?" ? "[^]?" : part.slice(-1).replace(/\W/, "\\$&");
  });
  return new RegExp(`^${source}$`).test(text);
}

/** Chrome holds a page load for the guard. Would it hold this one for the relay too? */
function isWanted(patterns, { url }) {
  return patterns.some(
    (p) =>
      (p.resourceType ?? "Document") === "Document" &&
      (p.requestStage ?? "Request") === "Request" &&
      matches(p.urlPattern ?? "*", url),
  );
}

/**
 * The answer for a function that threw. Playwright shows the text of an exception, but puts "Execution
 * context was destroyed" in place of the text of a callFunctionOn that failed.
 */
function thrown(error) {
  const description = String(error);
  const exception = { type: "object", subtype: "error", className: "Error", description };
  const at = { exceptionId: 0, text: "Uncaught", lineNumber: 0, columnNumber: 0 };
  return { result: exception, exceptionDetails: { ...at, exception } };
}

/**
 * @param send           (tabId, method, params) => answer of Chrome
 * @param crossSiteError (from, to) => Error for a move to another site, or null
 * @param onEscape       (tabId) => called when a refused load got through; the share must end
 * @param onWarning      (tabId, url) => called when a load cannot go on, because Chrome shows a warning
 */
export function guardSites({ send, crossSiteError, onEscape, onWarning }) {
  const states = new Map();
  // Names of relay scripts. Not per share: a script of an earlier one may still be in the page.
  const names = new Set();

  const newState = () => ({
    on: false, // every load is held and reported: now commands may run
    frameId: "", // the main frame
    page: "", // the last real page: about:blank does not make the tab free to go anywhere
    home: "", // the first one, on the site the user shared
    scripts: new Set(), // relay scripts without an answer yet
    activeAt: 0, // when one of them was through with its own statements, or at its end
    paused: false, // by the debugger
    scripted: true, // the open page may hold code of the relay, also from an earlier share
    scriptedForGood: false, // and so may every page to come
    fullStacks: false, // while Runtime is off Chrome reports only the last function of a stack
    asked: new Map(), // address → a load asked for while a relay script had no answer yet
    fromRelay: new Set(), // loads a relay script started
    refused: new Map(), // load → timer that stops it when it is not held
    move: null, // the step through history under way, if a script of the relay may have made it
    asksToLeave: false, // the dialog that is open is the page's question whether to leave it
    bypass: false, // Chrome leaves service workers out right now
    relayBypasses: false, // because the relay wants that
    relayGets: new Set(["Page"]), // domains whose events go on to the relay
    wanted: null, // patterns of the loads the relay wants to hold itself
    held: new Set(), // loads the relay holds right now
  });

  /** Why a script may not go to this address, or null. Only a web address is a site. */
  const away = (state, url) => (/^https?:/i.test(url) ? crossSiteError(state.page, url) : null);

  /**
   * The same for a move through history. Back to the site the user shared is fine: after a click that
   * led away, it is the way back.
   */
  const awayInHistory = (state, url) => crossSiteError(state.home, url) && away(state, url);

  function shows(state, url) {
    if (/^(https?|file):/i.test(url)) {
      state.page = url;
      state.home ||= url;
    }
  }

  /** This script asked for the load. When it leads to another site, the script hears so at once. */
  function blame(load, script) {
    load.byRelay = true;
    load.unseen ||= script.unseen;
    if (load.error) {
      script.refuse(load.error);
    }
  }

  function startedByRelay(state, stack, asked) {
    if (asked?.unseen) {
      return true;
    }
    const begin = stack?.callFrames?.at(-1);
    if (!begin) {
      return Boolean(asked?.byRelay) && asked.reason !== "anchorClick"; // a click on a link has no stack
    }
    if (RELAY_CODE.test(begin.url) || names.has(begin.url)) {
      return state.scripted;
    }
    return Boolean(asked?.byRelay) && !asked.fullStacks;
  }

  /**
   * A service worker has its page there within 5 ms, and Chrome does not hold it. The news that a script
   * asks for a page is too late to leave service workers out: the load begins 2 ms after it. So they are
   * left out from before a relay script runs until it has its answer, and until the loads it asked for
   * have begun. Then Chrome has decided, also for the sites the server sends a load on to. Not longer,
   * because the site of the page may need its own one.
   */
  function bypassServiceWorkers(tabId, state) {
    const bypass = state.relayBypasses || state.scripts.size > 0 || state.asked.size > 0;
    // A script of an earlier session of the debugger can end now. It has no say in this one.
    if (bypass !== state.bypass && states.get(tabId) === state) {
      state.bypass = bypass;
      void send(tabId, "Network.setBypassServiceWorker", { bypass }).catch(() => {});
    }
  }

  /** Refuses a load, and stops it unless Chrome holds it within this time. These scripts hear why. */
  function refuse(tabId, state, loadId, error, heldWithinMs, scripts) {
    console.warn(`[tinkerclaw-relay] a relay script tried to move tab ${tabId}: ${error.message}`);
    for (const script of scripts) {
      script.refuse(error);
    }
    const stop = () => void send(tabId, "Page.stopLoading").catch(() => {});
    // Without a timer when there is nothing to wait for: it can come late while Chrome sends many events.
    state.refused.set(loadId, heldWithinMs ? setTimeout(stop, heldWithinMs) : stop());
  }

  /**
   * One of these scripts made the step through history. Chrome does not hold a page from its cache, and
   * has it there within 3 to 6 ms.
   */
  function judgeMove(tabId, state, scripts) {
    const { url, loaderId } = state.move;
    state.move.scripts = new Set(); // that question is answered
    const error = awayInHistory(state, url);
    if (error) {
      refuse(tabId, state, loaderId, error, 0, scripts);
    } else if (!away(state, url)) {
      state.fromRelay.add(loaderId); // the server may send it on to another site
    }
  }

  const handlers = {
    /** Sent from inside the script that asks for a page. */
    "Page.frameRequestedNavigation"(_tabId, state, { frameId, url, reason, disposition }) {
      // Not mailto: and the like. No load follows, so nothing would end the wait for it.
      if (frameId !== state.frameId || disposition !== "currentTab" || !/^https?:/i.test(url)) {
        return;
      }
      state.asked.delete(bare(url)); // a load that was asked for before, but never began
      if (state.scripts.size === 0) {
        return;
      }
      const load = {
        reason,
        at: Date.now(),
        error: away(state, url),
        scripts: new Set(state.scripts), // one of these may have asked for it
        byRelay: false,
        unseen: false,
        fullStacks: state.fullStacks,
      };
      state.asked.set(bare(url), load);
      for (const script of state.scripts) {
        if (script.running) {
          blame(load, script);
        }
      }
    },

    /** A load takes the place of the one before. This is the first news of a step through history. */
    "Page.frameStartedNavigating"(tabId, state, { frameId, url, loaderId, navigationType }) {
      if (frameId !== state.frameId) {
        return;
      }
      state.move = null;
      // "restore": the entry is older than the browser session.
      if (!/^(history|restore)/.test(navigationType)) {
        return;
      }
      const at = Date.now();
      const isByScript =
        [...state.scripts].some((script) => script.running) || at - state.activeAt < A_MOMENT_MS;
      if (isByScript || state.scripts.size > 0) {
        state.move = { url, loaderId, at, scripts: new Set(state.scripts) };
      }
      if (isByScript) {
        judgeMove(tabId, state, state.scripts);
      }
    },

    /** A load begins, or follows a redirect: then with the same id. */
    "Network.requestWillBeSent"(tabId, state, params) {
      const { requestId, request, type, frameId, initiator, redirectResponse } = params;
      if (type !== "Document" || frameId !== state.frameId) {
        return;
      }
      const asked = state.asked.get(bare(request.url));
      state.asked.delete(bare(request.url));
      if (!redirectResponse && startedByRelay(state, initiator?.stack, asked)) {
        state.fromRelay.add(requestId);
      }
      const error = state.fromRelay.has(requestId) && away(state, request.url);
      if (error) {
        const untold = asked?.byRelay ? [] : state.scripts;
        refuse(tabId, state, requestId, error, HELD_WITHIN_MS, untold);
      }
    },

    "Page.frameNavigated"(tabId, state, { frame, type }) {
      if (frame.parentId) {
        return;
      }
      const url = frame.unreachableUrl ?? frame.url; // a site that is down is still another site
      const escaped =
        state.refused.has(frame.loaderId) ||
        (state.move !== null && awayInHistory(state, url) !== null);
      state.fromRelay.delete(frame.loaderId);
      state.refused.delete(frame.loaderId);
      state.move = null;
      state.asked.clear();
      state.paused = false;
      state.frameId = frame.id;
      // During a load Chrome keeps scripts back. One that has no answer yet runs in this page.
      state.scripted =
        state.scriptedForGood || state.scripts.size > 0 || type === "BackForwardCacheRestore";
      shows(state, frame.url);
      if (escaped) {
        states.delete(tabId); // from here on the relay can do nothing in the tab, and hears nothing
        onEscape(tabId);
      }
    },

    "Page.javascriptDialogOpening"(_tabId, state, { type }) {
      state.asksToLeave = type === "beforeunload";
    },

    /** Whoever stays on the page now may still go to that address later. */
    "Page.javascriptDialogClosed"(_tabId, state, { result }) {
      if (state.asksToLeave && !result) {
        state.asked.clear(); // no load follows
      }
    },

    "Debugger.paused"(_tabId, state) {
      state.paused = true;
    },

    "Debugger.resumed"(_tabId, state) {
      state.paused = false;
    },

    "Runtime.executionContextCreated"(_tabId, state) {
      state.fullStacks = true;
    },
  };

  /** Chrome holds a request. Every one needs an answer, or the page never comes. */
  function onHeld(tabId, state, params) {
    const { requestId, networkId, frameId, request, resourceType } = params;
    if (state?.refused.has(networkId)) {
      clearTimeout(state.refused.get(networkId));
      const errorReason = "Aborted"; // this one keeps the open page
      void send(tabId, "Fetch.failRequest", { requestId, errorReason }).catch(() => {});
      return false;
    }
    // Anything but the start of a page load is held only because the relay asked for it.
    const isPageLoad =
      resourceType === "Document" && !params.responseStatusCode && !params.responseErrorReason;
    if (state?.wanted && (!isPageLoad || isWanted(state.wanted, request))) {
      state.held.add(requestId);
      return true;
    }
    void send(tabId, "Fetch.continueRequest", { requestId }).catch((err) => {
      const isMainPage = isPageLoad && (!state || frameId === state.frameId);
      if (isMainPage && String(err).includes(REFUSED_ON_WARNING)) {
        onWarning(tabId, request.url + (request.urlFragment ?? ""));
      }
      // Refused for another reason: the request is gone by now.
    });
    return false;
  }

  /** Runs a script of the relay. It fails if it asks for another site. */
  async function run(tabId, state, method, forward) {
    // The stack does not show the relay when the debugger paused the page: it begins with the code
    // that was paused. Nor for the scripts in a document that the relay writes.
    const unseen = state.paused || method === "Page.setDocumentContent";
    const script = { running: true, unseen, error: null, refuse: null };
    const refused = new Promise((_resolve, reject) => {
      script.refuse = (error) => {
        script.error ??= error;
        reject(error);
      };
    });
    state.scripts.add(script);
    state.scripted = true;
    bypassServiceWorkers(tabId, state); // Chrome does this first, and then runs the script
    const answer = (async () => await forward())();
    // Chrome answers this one as soon as the statements of the script are over, also when the script
    // goes on waiting for something. The answer of the script waits for it, because the news that the
    // script asked for another site can arrive after that answer.
    const over = send(tabId, "Runtime.evaluate", { expression: "0" })
      .catch(() => {})
      .then(() => {
        script.running = false;
        state.activeAt = Date.now();
      });
    // Not when it failed: then its page went away under it.
    const ended = answer.then((result) => {
      state.activeAt = Date.now();
      const isItsOwn = ({ scripts, at }) =>
        scripts.has(script) && state.activeAt - at < A_MOMENT_MS;
      for (const load of state.asked.values()) {
        if (isItsOwn(load)) {
          blame(load, script);
        }
      }
      if (state.move && isItsOwn(state.move)) {
        judgeMove(tabId, state, [script]);
      }
      return result;
    });
    const through = ended.finally(() => Promise.race([over, wait(1000)]));
    // A refused script goes on. It may ask for the next page.
    const forget = () => {
      state.scripts.delete(script);
      bypassServiceWorkers(tabId, state);
    };
    void through.then(forget, forget);
    try {
      return await Promise.race([refused, through]);
    } catch (err) {
      if (err === script.error && method === "Runtime.callFunctionOn") {
        return thrown(err);
      }
      throw err;
    }
  }

  /** Does what a command of the relay asks for, as far as the guard lets it. */
  async function execute(tabId, state, method, params, forward) {
    for (const name of namesIn(params)) {
      names.add(name);
    }
    if (RUNS_SCRIPT.test(method)) {
      return await run(tabId, state, method, forward);
    }
    if (method === "Network.setBypassServiceWorker") {
      state.relayBypasses = Boolean(params?.bypass);
      bypassServiceWorkers(tabId, state);
      return {};
    }
    if (method === "Runtime.setMaxCallStackSizeToCapture") {
      throw new Error("Tinkerclaw: the relay cannot shorten the call stacks of a shared tab.");
    }
    if (method === "Page.navigateToHistoryEntry") {
      const { entries } = await send(tabId, "Page.getNavigationHistory");
      const entry = entries.find(({ id }) => id === params?.entryId);
      const error = entry && awayInHistory(state, entry.url);
      if (error) {
        throw error;
      }
    }
    if (params?.source || params?.scriptSource || params?.scriptToEvaluateOnLoad) {
      state.scripted = true;
      state.scriptedForGood = true;
    }
    if (method === "Fetch.enable") {
      const before = state.wanted;
      state.wanted = params?.patterns ?? [{ urlPattern: "*" }];
      try {
        const patterns = [PAGE_LOADS, ...state.wanted];
        return await send(tabId, method, { ...params, patterns });
      } catch (err) {
        state.wanted = before;
        throw err;
      }
    }
    if (method === "Fetch.disable") {
      state.wanted = null;
      const answer = await send(tabId, "Fetch.enable", { patterns: [PAGE_LOADS] });
      // What the relay still holds goes on, as it does when Chrome gets Fetch.disable.
      for (const requestId of state.held) {
        void send(tabId, "Fetch.continueRequest", { requestId }).catch(() => {});
      }
      state.held.clear();
      return answer;
    }
    if (/^Fetch\.(continue|fail|fulfill)/.test(method)) {
      state.held.delete(params?.requestId);
    }
    const [domain, action] = method.split(".");
    if (action === "enable") {
      state.relayGets.add(domain);
    }
    if (action === "disable") {
      state.relayGets.delete(domain);
      // The guard lives on the events of these two. The relay just gets them no more.
      if (domain === "Network") {
        state.relayBypasses = false;
        bypassServiceWorkers(tabId, state);
        return await send(tabId, "Network.enable", KEEP_NO_ANSWERS);
      }
      if (domain === "Page") {
        return {};
      }
    }
    const answer = await forward();
    if (method === "Runtime.disable") {
      state.fullStacks = false; // news of a context that is older than this answer has come by now
    }
    if (method === "Debugger.disable") {
      state.paused = false; // Chrome lets a paused page go on without a word
    }
    return answer;
  }

  return {
    /**
     * Call it with the debugger on the tab, before any command of the relay. Throws if it fails. `home`
     * is what stop() returned, when the debugger was only off for a while.
     */
    async start(tabId, home = "") {
      const state = newState();
      states.set(tabId, state);
      shows(state, home); // it counts while the tab shows an empty page
      await send(tabId, "Page.enable");
      await send(tabId, "Network.enable", KEEP_NO_ANSWERS);
      await send(tabId, "Fetch.enable", { patterns: [PAGE_LOADS] });
      const { frame } = (await send(tabId, "Page.getFrameTree")).frameTree;
      state.frameId = frame.id;
      shows(state, frame.url);
      state.on = true;
    },

    /** Returns the first page of the share. */
    stop(tabId) {
      const home = states.get(tabId)?.home;
      states.delete(tabId);
      return home;
    },

    /** The last real page of the tab. */
    lastPage: (tabId) => states.get(tabId)?.page ?? "",

    /** Takes a debugger event of the tab. Returns whether the relay gets it too. */
    event(tabId, method, params) {
      const state = states.get(tabId);
      if (method === "Fetch.requestPaused") {
        return onHeld(tabId, state, params);
      }
      if (!state) {
        return false;
      }
      handlers[method]?.(tabId, state, params);
      bypassServiceWorkers(tabId, state);
      const domain = method.split(".")[0];
      const isWanted = (domain !== "Page" && domain !== "Network") || state.relayGets.has(domain);
      return isWanted && states.has(tabId);
    },

    /** Takes a command of the relay for the tab; `forward` sends it to Chrome as it is. */
    async command(tabId, method, params, forward) {
      const state = states.get(tabId);
      if (!state?.on) {
        throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
      }
      const answer = await execute(tabId, state, method, params, forward);
      if (states.get(tabId) !== state) {
        // The answer may be about another site: the tab went there, and that ended the share.
        throw new Error("Tinkerclaw: this tab is no longer shared.");
      }
      return answer;
    },
  };
}
