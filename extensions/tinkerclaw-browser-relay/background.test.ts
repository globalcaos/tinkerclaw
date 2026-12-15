import { afterEach, describe, expect, it } from "vitest";
import {
  EXTENSION_ID,
  type FakeChrome,
  loadBackground,
  makeFakeChrome,
  online,
  settle,
} from "./fake-chrome.test-support.js";

let unload: (() => void) | undefined;
afterEach(() => {
  unload?.();
  unload = undefined;
});

async function start(
  storage: Record<string, unknown> = {},
  prepare: (fake: FakeChrome) => void = () => {},
  session: Record<string, unknown> = {},
): Promise<FakeChrome> {
  const fake = makeFakeChrome(storage, session);
  prepare(fake);
  ({ unload } = await loadBackground(fake));
  return fake;
}

/** A tab in a group titled "Tinker Shared" that nobody shared with a click. */
function groupHolds(fake: FakeChrome, tabId: number) {
  fake.tabIds.add(tabId);
  fake.answers.set("tabGroups.query", (q) =>
    Promise.resolve(
      (q as { title?: string }).title === "Tinker Shared"
        ? [{ id: 40, title: "Tinker Shared" }]
        : [],
    ),
  );
  fake.answers.set("tabs.query", (q) =>
    Promise.resolve((q as { groupId?: number }).groupId === 40 ? [{ id: tabId }] : []),
  );
}

/** A click on the icon while `tabId` is the active tab, as Chrome normally sees it. */
function click(fake: FakeChrome, tabId: number) {
  fake.tabIds.add(tabId);
  fake.answers.set("tabs.query", () => Promise.resolve([{ id: tabId }]));
  fake.fire("action.onClicked", { id: tabId, active: true });
}

/** Share `tabId` by clicking the icon on it, with the relay online. */
async function share(fake: FakeChrome, tabId: number) {
  click(fake, tabId);
  await settle();
}

/** What the worker answers a Tinker page that asks the local helper to `ping`. */
async function askHelper(
  fake: FakeChrome,
  url: string,
): Promise<{ reply: unknown; helped: boolean }> {
  let helped = false;
  fake.answers.set("runtime.sendNativeMessage", (_host, _msg, cb) => {
    helped = true;
    (cb as (r: unknown) => void)({ ok: true });
  });
  const reply = await new Promise((resolve) => {
    fake.fire(
      "runtime.onMessage",
      { tinkerLocal: { action: "ping" } },
      { id: EXTENSION_ID, url, origin: new URL(url).origin },
      resolve,
    );
  });
  return { reply, helped };
}

describe("local helper: who may reach it", () => {
  it("refuses an unrelated web site that has /tinker/ in its path", async () => {
    const fake = await start();
    const { reply, helped } = await askHelper(fake, "https://attacker.example/tinker/x.html");
    expect(helped).toBe(false);
    expect(reply).toMatchObject({ ok: false });
  });

  it("refuses /tinker/ that is only in the query or another path segment", async () => {
    const fake = await start();
    for (const url of [
      "http://127.0.0.1:18789/home?next=/tinker/",
      "http://127.0.0.1:18789/x/tinker/",
      "http://127.0.0.1.attacker.example/tinker/",
    ]) {
      expect((await askHelper(fake, url)).helped, url).toBe(false);
    }
  });

  it("serves the Tinker page on this machine", async () => {
    const fake = await start();
    for (const url of ["http://127.0.0.1:18789/tinker/", "http://localhost:18789/tinker/chat"]) {
      const { reply, helped } = await askHelper(fake, url);
      expect(helped, url).toBe(true);
      expect(reply).toEqual({ ok: true });
    }
  });

  it("serves the Tinker page of the gateway set as relay host, and no other host", async () => {
    const fake = await start({ relayHost: "192.0.2.10" });
    expect((await askHelper(fake, "http://192.0.2.10:18789/tinker/")).helped).toBe(true);
    expect((await askHelper(fake, "http://192.0.2.11:18789/tinker/")).helped).toBe(false);
  });
});

describe("restoring shares after a restart", () => {
  it("does not share a tab that only sits in the Tinker Shared group, once the browser has been up", async () => {
    // The worker restarts mid-session (Chrome recycles it every ~30 s idle). A tab dragged into the
    // group, or opened from a link in a shared tab (Chrome puts it in the same group), was never shared.
    const fake = await start({}, (f) => groupHolds(f, 5), {
      tinkerGroupRestoreUntil: Date.now() - 1,
    });
    await settle(31_000);
    expect(fake.attached).toEqual([]);
  });

  it("restores the Tinker Shared group when the browser has just started", async () => {
    const fake = await start({}, (f) => groupHolds(f, 5));
    await settle(31_000);
    expect(fake.attached).toEqual([5]);
  });

  it("does not attach a tab id saved in an earlier browser session", async () => {
    // Tab ids start again with each browser session: id 5 is now some other page.
    const fake = await start({ tinkerSharedTabs: [5] }, (f) => f.tabIds.add(5));
    await settle(31_000);
    expect(fake.attached).toEqual([]);
  });

  it("re-attaches a tab shared in this browser session when the worker restarts", async () => {
    const fake = await start({}, (f) => f.tabIds.add(5), {
      tinkerSharedTabs: [5],
      tinkerGroupRestoreUntil: Date.now() - 1,
    });
    await settle(31_000);
    expect(fake.attached).toEqual([5]);
  });
});

describe("clicking the icon", () => {
  it("shares the tab that was clicked, not whatever tab is active by then", async () => {
    const fake = await start({}, (f) => {
      online(f);
      f.tabIds.add(9);
    });
    // The user clicked the icon on tab 7; by the time the worker asks, tab 9 is active.
    fake.tabIds.add(7);
    fake.answers.set("tabs.query", () => Promise.resolve([{ id: 9 }]));
    fake.fire("action.onClicked", { id: 7, active: true });
    await settle();
    expect(fake.attached).toEqual([7]);
  });

  it("unshares a tab that is reconnecting (badge …) instead of sharing it again", async () => {
    const fake = await start({}, online);
    await share(fake, 7);
    fake.fire("debugger.onDetach", { tabId: 7 }, undefined); // worker recycle: transient
    await settle();
    click(fake, 7);
    await settle(60_000);
    expect(fake.attached).toEqual([7]);
    expect(fake.session.tinkerSharedTabs ?? []).toEqual([]);
  });

  it("a second click while the share is still connecting leaves nothing attached", async () => {
    const fake = await start({}, online);
    click(fake, 7);
    click(fake, 7);
    await settle(60_000);
    const live = fake.attached.length - fake.detached.filter((id) => id === 7).length;
    expect(live).toBeLessThanOrEqual(0);
    expect(fake.session.tinkerSharedTabs ?? []).toEqual([]);
  });
});

describe("Chrome's Cancel on the debugging bar", () => {
  it("ends the share for good instead of re-attaching a second later", async () => {
    const fake = await start({}, online);
    await share(fake, 7);
    fake.fire("debugger.onDetach", { tabId: 7 }, "canceled_by_user");
    await settle(60_000);
    expect(fake.attached).toEqual([7]);
    expect(fake.session.tinkerSharedTabs ?? []).toEqual([]);
  });
});

describe("the relay connection", () => {
  it("never sends the new relay's token to the old relay host", async () => {
    let release = () => {};
    const fake = await start({ relayHost: "192.0.2.1", relayToken: "token-A" }, (f) => {
      online(f);
      const answer = f.fetch;
      f.fetch = (url) =>
        url.includes("/extension/status") &&
        !f.fetched.slice(0, -1).some((u) => u.includes("status"))
          ? new Promise((resolve) => {
              release = () => resolve(answer(url));
            })
          : answer(url);
    });
    click(fake, 7);
    await settle();
    // The user saves relay B while the worker still probes A's port.
    Object.assign(fake.storage, { relayHost: "192.0.2.2", relayToken: "token-B" });
    release();
    await settle();
    expect(fake.sockets.length).toBeGreaterThan(0);
    for (const socket of fake.sockets) {
      const url = new URL(socket.url);
      const token = url.searchParams.get("token");
      expect(`${url.hostname} ${token}`, socket.url).toMatch(
        /^(192\.0\.2\.1 token-A|192\.0\.2\.2 token-B)$/,
      );
    }
  });

  it("closes a socket that took too long to open, so a late open cannot leave a dead connection", async () => {
    const fake = await start({}, (f) => {
      online(f);
      f.autoOpen = false;
    });
    click(fake, 7);
    await settle(5_001);
    const late = fake.sockets[0];
    expect(late).toBeDefined();
    late.open(); // the handshake finishes after the worker gave up
    expect(late.closed).toBe(true);
  });
});
