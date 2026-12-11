// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clockOf,
  gatewayLamp,
  GW_RECONNECT_WINDOW_MS,
  mountStatusLights,
  SAY_MS,
  type GatewayFacts,
} from "./status-lights.js";

const at = (h: number, m: number) => new Date(2026, 11, 5, h, m).getTime();
const facts = (over: Partial<GatewayFacts>): GatewayFacts => ({
  connected: false,
  everConnected: false,
  downSince: 0,
  tries: 0,
  connectedSince: 0,
  now: at(13, 5),
  ...over,
});

describe("gateway lamp: what the page knows → a state and a sentence", () => {
  it("connected: green, and since when", () => {
    expect(gatewayLamp(facts({ connected: true, connectedSince: at(9, 7) }))).toEqual({
      state: "connected",
      hint: "Gateway: connected since 09:07",
    });
    expect(gatewayLamp(facts({ connected: true })).hint).toBe("Gateway: connected");
  });

  it("the first dial, before anything has failed: connecting", () => {
    expect(gatewayLamp(facts({}))).toEqual({ state: "connecting", hint: "Gateway: connecting…" });
  });

  it("an outage in its fast re-dial minute: reconnecting, with the try", () => {
    const lamp = gatewayLamp(facts({ everConnected: true, downSince: at(13, 5) - 4000, tries: 3 }));
    expect(lamp).toEqual({ state: "reconnecting", hint: "Gateway: reconnecting, try 3" });
    // a page that never reached the gateway is still connecting
    expect(gatewayLamp(facts({ downSince: at(13, 5) - 4000, tries: 2 })).hint).toBe(
      "Gateway: connecting, try 2",
    );
    // the drop itself counts as the first try
    expect(gatewayLamp(facts({ everConnected: true, downSince: at(13, 5), tries: 0 })).hint).toBe(
      "Gateway: reconnecting, try 1",
    );
  });

  it("past the minute: down, since when, and that it keeps trying", () => {
    const downSince = at(13, 2);
    const lamp = gatewayLamp(
      facts({ everConnected: true, downSince, tries: 90, now: downSince + GW_RECONNECT_WINDOW_MS }),
    );
    expect(lamp.state).toBe("down");
    expect(lamp.hint).toBe("Gateway: no connection since 13:02\nTrying again every 2 s.");
    expect(
      gatewayLamp(facts({ downSince, tries: 90, now: downSince + GW_RECONNECT_WINDOW_MS - 1 }))
        .state,
    ).toBe("reconnecting");
  });

  it("speaks the page's language through the look's dictionary", () => {
    const es: Record<string, string> = {
      "Gateway: reconnecting, try {n}": "Gateway: reconectando, intento {n}",
    };
    const t = (english: string) => es[english] ?? english;
    expect(
      gatewayLamp(facts({ everConnected: true, downSince: at(13, 5) - 5000, tries: 2 }), t).hint,
    ).toBe("Gateway: reconectando, intento 2");
  });

  it("clockOf is HH:MM, zero-padded", () => {
    expect(clockOf(at(7, 3))).toBe("07:03");
    expect(clockOf(at(23, 59))).toBe("23:59");
  });
});

describe("the lights in the page", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
    document.body.className = "";
  });

  const mount = (opts?: Parameters<typeof mountStatusLights>[1]) => {
    document.body.innerHTML = '<div class="status-lights" id="status-lights"></div>';
    const host = document.getElementById("status-lights")!;
    return { host, lights: mountStatusLights(host, opts) };
  };

  it("starts as a connecting lamp and no ring; no words on screen", () => {
    const { host } = mount();
    const lamp = host.querySelector<HTMLElement>("#gw-lamp")!;
    expect(lamp.dataset.gwState).toBe("connecting");
    expect(lamp.dataset.hint).toBe("Gateway: connecting…");
    expect(lamp.getAttribute("aria-label")).toBe("Gateway: connecting…");
    expect(host.querySelector(".jev-ring")).toBeNull();
    expect(host.querySelector<HTMLElement>("#status-say")!.hidden).toBe(true);
    expect(host.textContent).toBe("");
  });

  it("follows the gateway and Jev, and tells an open tooltip each change", () => {
    const changed = vi.fn();
    const { host, lights } = mount({ changed });
    lights.setGateway({ state: "down", hint: "Gateway: no connection since 13:02" });
    const lamp = host.querySelector<HTMLElement>("#gw-lamp")!;
    expect(lamp.dataset.gwState).toBe("down");
    expect(lamp.dataset.hint).toBe("Gateway: no connection since 13:02");
    lights.setJev('<span class="jev-ring jev-ring--on" data-hint="Jev: on"></span>');
    expect(host.querySelector(".jev-ring--on")).not.toBeNull();
    const calls = changed.mock.calls.length;
    // the same ring again repaints nothing (an open tooltip keeps its node)
    lights.setJev('<span class="jev-ring jev-ring--on" data-hint="Jev: on"></span>');
    expect(changed.mock.calls.length).toBe(calls);
    lights.setJev("");
    expect(host.querySelector(".jev-ring")).toBeNull();
  });

  it("on the phone a tap shows the light's sentence for a few seconds", () => {
    vi.useFakeTimers();
    const { host, lights } = mount();
    document.body.classList.add("phone");
    lights.setGateway({ state: "reconnecting", hint: "Gateway: reconnecting, try 3" });
    lights.setJev('<span class="jev-ring jev-ring--paused" data-hint="Jev: on — paused"></span>');
    const say = host.querySelector<HTMLElement>("#status-say")!;
    host.querySelector<HTMLElement>("#gw-lamp")!.click();
    expect(say.hidden).toBe(false);
    expect(say.textContent).toBe("Gateway: reconnecting, try 3");
    vi.advanceTimersByTime(SAY_MS - 100);
    host.querySelector<HTMLElement>(".jev-ring")!.click();
    expect(say.textContent).toBe("Jev: on — paused");
    vi.advanceTimersByTime(SAY_MS - 100);
    expect(say.hidden).toBe(false);
    vi.advanceTimersByTime(200);
    expect(say.hidden).toBe(true);
  });

  it("on a desk a click says nothing: the hover already does", () => {
    const { host } = mount();
    host.querySelector<HTMLElement>("#gw-lamp")!.click();
    expect(host.querySelector<HTMLElement>("#status-say")!.hidden).toBe(true);
  });
});
