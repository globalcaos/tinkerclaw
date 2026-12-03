// The terminal page's own script (the page term.mjs serves), run against fake browser objects.
// Why (2026-11-29): the page must hold no socket while it is hidden, and come back cleanly.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import { createTerminal } from "./term.mjs";

function pageScript() {
  let html = "";
  createTerminal().handleHttp("/door/term/", { writeHead() {}, end: (body) => (html = body) });
  return html.slice(
    html.lastIndexOf("<script>") + "<script>".length,
    html.lastIndexOf("</script>"),
  );
}

function loadPage({ hidden = false } = {}) {
  const sockets = [];
  const timers = new Map();
  const listeners = {};
  const term = { writes: [], resets: 0, bufferType: "normal", type: null, parsed: [] };
  let nextTimer = 0;

  class FakeSocket {
    constructor() {
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.closed = true;
      this.readyState = 2;
    }
    open() {
      this.readyState = 1;
      this.onopen();
    }
    drop(code = 1006) {
      this.readyState = 3;
      this.onclose({ code });
    }
  }

  class FakeTerm {
    constructor() {
      this.cols = 80;
      this.rows = 24;
      this.parser = { registerOscHandler() {} };
      this.modes = {};
    }
    get buffer() {
      return { active: { type: term.bufferType, getLine: () => null } };
    }
    loadAddon() {}
    open() {}
    focus() {}
    reset() {
      term.resets++;
    }
    write(data, done) {
      term.writes.push(data);
      if (done) term.parsed.push(done);
    }
    paste() {}
    onData(fn) {
      term.type = fn;
    }
    registerLinkProvider() {}
    scrollLines() {}
  }

  const element = () => ({
    textContent: "",
    classList: { toggle() {}, remove() {} },
    addEventListener() {},
  });
  const status = element();
  const document = {
    hidden,
    getElementById: (id) => (id === "st" ? status : element()),
    querySelector: element,
    addEventListener: (name, fn) => (listeners[name] = fn),
  };
  const window = {
    Terminal: FakeTerm,
    FitAddon: class {
      fit() {}
    },
    addEventListener() {},
  };
  vm.runInNewContext(pageScript(), {
    window,
    document,
    location: { protocol: "http:", host: "door" },
    WebSocket: FakeSocket,
    setTimeout: (fn) => {
      timers.set(++nextTimer, fn);
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id),
  });

  const setHidden = (value) => {
    document.hidden = value;
    listeners.visibilitychange();
  };
  const runTimers = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const fn of due) fn();
  };
  return { sockets, timers, term, status, setHidden, runTimers };
}

describe("terminal page: no socket while hidden", () => {
  it("closes on hidden, does not retry, and reopens on visible", () => {
    const page = loadPage();
    page.sockets[0].open();
    page.setHidden(true);
    assert.equal(page.sockets[0].closed, true);
    // The close event of a socket the page closed itself must not start the retry ladder.
    page.sockets[0].drop(1000);
    assert.equal(page.timers.size, 0);
    assert.equal(page.sockets.length, 1);
    page.setHidden(false);
    assert.equal(page.sockets.length, 2);
    page.setHidden(false);
    assert.equal(page.sockets.length, 2, "one socket only");
  });

  it("cancels a pending retry when it is hidden", () => {
    const page = loadPage();
    page.sockets[0].open();
    page.sockets[0].drop();
    assert.equal(page.timers.size, 1);
    page.setHidden(true);
    assert.equal(page.timers.size, 0);
    page.setHidden(false);
    assert.equal(page.sockets.length, 2);
  });

  it("still retries a dropped socket while visible", () => {
    const page = loadPage();
    page.sockets[0].open();
    page.sockets[0].drop();
    page.runTimers();
    assert.equal(page.sockets.length, 2);
  });

  it("opens nothing when loaded hidden", () => {
    const page = loadPage({ hidden: true });
    assert.equal(page.sockets.length, 0);
    page.setHidden(false);
    assert.equal(page.sockets.length, 1);
  });

  it("stays off after another screen took the shell", () => {
    const page = loadPage();
    page.sockets[0].open();
    page.sockets[0].drop(4000);
    page.setHidden(true);
    page.setHidden(false);
    assert.equal(page.sockets.length, 1);
    assert.equal(page.status.textContent, "opened on another screen");
  });
});

describe("terminal page: the replay after a hidden spell", () => {
  const reopen = (bufferType) => {
    const page = loadPage();
    page.term.bufferType = bufferType;
    page.sockets[0].open();
    page.sockets[0].onmessage({ data: "first output" });
    assert.equal(page.term.resets, 0);
    page.setHidden(true);
    page.setHidden(false);
    page.sockets[1].open();
    page.sockets[1].onmessage({ data: "replay" });
    return page;
  };
  const typed = (socket) => socket.sent.filter((m) => m.t === "i").map((m) => m.d);

  it("starts a plain shell clean, and leaves a full-screen app's screen alone", () => {
    assert.equal(reopen("normal").term.resets, 1);
    assert.equal(reopen("alternate").term.resets, 0);
  });

  it("drops the terminal's answers to the replay, then sends typing again", () => {
    const page = reopen("alternate");
    page.term.type("\x1b[?1;2c");
    assert.deepEqual(typed(page.sockets[1]), []);
    page.term.parsed.shift()();
    page.term.type("ls");
    assert.deepEqual(typed(page.sockets[1]), ["ls"]);
    page.sockets[1].onmessage({ data: "live" });
    assert.equal(page.term.parsed.length, 0, "only the first message is treated as a replay");
  });
});
