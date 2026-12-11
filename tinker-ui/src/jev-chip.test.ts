// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createJevChip, parseJevStatus, renderJevRing } from "./jev-chip.js";

const base = {
  state: "dormant",
  on: false,
  keySource: null,
  reason: "no-token",
  since: 1,
  lastProbe: null,
  breakerOpen: false,
  enables: ["safety checks", "routing reads", "recipe ranking"],
  tokenFile: "/home/u/.openclaw/jev/token",
  line: "Jev: off — no token (enables: safety checks, routing reads, recipe ranking)",
};

describe("jev ring: parsing", () => {
  it("accepts a status and nothing else", () => {
    expect(parseJevStatus(base)?.state).toBe("dormant");
    expect(parseJevStatus(null)).toBeNull();
    expect(parseJevStatus({ state: "weird", line: "x" })).toBeNull();
    expect(parseJevStatus({ state: "armed" })).toBeNull(); // no line to show
  });

  it("reads the optional stand-in judge; an older gateway sends none", () => {
    expect(parseJevStatus(base)?.fallback).toBeUndefined();
    expect(
      parseJevStatus({ ...base, fallback: { active: true, judge: " Sonnet ", since: 5 } })
        ?.fallback,
    ).toEqual({ active: true, judge: "Sonnet", since: 5 });
    expect(
      parseJevStatus({ ...base, fallback: { active: true, judge: "", since: -1 } })?.fallback,
    ).toEqual({
      active: true,
    });
    expect(parseJevStatus({ ...base, fallback: { active: "yes" } })?.fallback).toBeUndefined();
  });
});

const ring = (raw: Record<string, unknown>) => {
  const html = renderJevRing(parseJevStatus(raw));
  const host = document.createElement("div");
  host.innerHTML = html;
  return host.querySelector<HTMLElement>(".jev-ring")!;
};

describe("jev ring: what is drawn", () => {
  it("draws nothing before the gateway has answered (an older gateway has no such method)", () => {
    expect(renderJevRing(null)).toBe("");
  });

  it("dormant: a grey dashed ring, the whole line and where the token goes in the hover", () => {
    const el = ring(base);
    expect(el.className).toBe("jev-ring jev-ring--off");
    expect(el.dataset.jevState).toBe("dormant");
    expect(el.getAttribute("aria-label")).toBe("Jev: off — no token");
    const hint = el.dataset.hint!;
    expect(hint).toContain("enables: safety checks, routing reads, recipe ranking");
    expect(hint).toContain("/home/u/.openclaw/jev/token");
    // the page's own tooltip, not the browser's
    expect(el.hasAttribute("title")).toBe(false);
    // no words on screen: a ring only
    expect(el.textContent).toBe("");
    expect(el.querySelector("circle.jev-ring-line")).not.toBeNull();
    expect(el.querySelector(".jev-ring-fill")).toBeNull();
  });

  it("armed: the calm ring, 'Jev: on'", () => {
    const el = ring({ ...base, state: "armed", on: true, line: "Jev: on" });
    expect(el.className).toBe("jev-ring jev-ring--on");
    expect(el.getAttribute("aria-label")).toBe("Jev: on");
    expect(el.dataset.hint).toBe("Jev: on");
  });

  it("unverified pulses, paused is amber, refused is red: each its own class", () => {
    const u = ring({
      ...base,
      state: "unverified",
      on: true,
      line: "Jev: on — token not checked yet",
    });
    expect(u.className).toBe("jev-ring jev-ring--checking");
    expect(u.getAttribute("aria-label")).toBe("Jev: on — checking");
    const r = ring({
      ...base,
      state: "rejected",
      on: false,
      line: "Jev: off — the token was rejected by Jev",
    });
    expect(r.className).toBe("jev-ring jev-ring--refused");
    expect(r.getAttribute("aria-label")).toBe("Jev: off — token refused");
    expect(r.dataset.hint).toContain("Put the token in");
    const p = ring({
      ...base,
      state: "armed",
      on: true,
      breakerOpen: true,
      line: "Jev: on — paused for a moment after errors",
    });
    expect(p.className).toBe("jev-ring jev-ring--paused");
    expect(p.getAttribute("aria-label")).toBe("Jev: on — paused");
  });

  it("a stand-in judge fills the ring's lower half and leads the hover", () => {
    const since = new Date(2026, 11, 5, 13, 2).getTime();
    const el = ring({
      ...base,
      state: "armed",
      on: true,
      breakerOpen: true,
      line: "Jev: on — paused for a moment after errors",
      fallback: { active: true, judge: "Sonnet", since },
    });
    expect(el.className).toBe("jev-ring jev-ring--paused jev-ring--fallback");
    expect(el.querySelector("path.jev-ring-fill")).not.toBeNull();
    expect(el.dataset.hint!.split("\n")[0]).toBe(
      "Jev is not answering. Sonnet judges in its place since 13:02.",
    );
    expect(el.dataset.hint).toContain("Jev: on — paused for a moment after errors");
    expect(el.getAttribute("aria-label")).toBe("Jev: on — paused — Sonnet judges in its place");
  });

  it("the stand-in's name defaults to Sonnet, and no time is said when none is sent", () => {
    const el = ring({
      ...base,
      state: "armed",
      on: true,
      line: "Jev: on",
      fallback: { active: true },
    });
    expect(el.dataset.hint!.split("\n")[0]).toBe(
      "Jev is not answering. Sonnet judges in its place.",
    );
  });

  it("an inactive or malformed fallback draws the plain ring", () => {
    for (const fallback of [
      { active: false, judge: "Sonnet" },
      { judge: "Sonnet" },
      "yes",
      1,
      null,
    ]) {
      const el = ring({ ...base, state: "armed", on: true, line: "Jev: on", fallback });
      expect(el.className).toBe("jev-ring jev-ring--on");
      expect(el.querySelector(".jev-ring-fill")).toBeNull();
      expect(el.dataset.hint).not.toContain("not answering");
    }
  });

  it("escapes what the gateway sends", () => {
    const html = renderJevRing(
      parseJevStatus({
        ...base,
        tokenFile: "<img src=x onerror=1>",
        line: 'Jev: off <b>x</b> "q"',
        fallback: { active: true, judge: "<script>" },
      }),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>x</b>");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('"q"');
  });

  it("never draws a token, even if one were sent", () => {
    const html = renderJevRing(
      parseJevStatus({ ...base, token: "tok-secret", apiKey: "tok-secret" } as never),
    );
    expect(html).not.toContain("tok-secret");
  });
});

describe("jev ring: the live state", () => {
  it("asks on connect and repaints; an unknown method leaves it empty", async () => {
    const repaint = vi.fn();
    const chip = createJevChip({ req: async () => base, repaint });
    expect(chip.html()).toBe("");
    await chip.onConnected();
    expect(chip.html()).toContain('aria-label="Jev: off — no token"');
    expect(repaint).toHaveBeenCalled();

    const old = createJevChip({
      req: async () => {
        throw new Error("unknown method: jev.status");
      },
      repaint: vi.fn(),
    });
    await old.onConnected();
    expect(old.html()).toBe("");
  });

  it("follows jev.status events, and ignores anything malformed", async () => {
    const repaint = vi.fn();
    const chip = createJevChip({ req: async () => base, repaint });
    await chip.onConnected();
    chip.onEvent({ ...base, state: "armed", on: true, line: "Jev: on" });
    expect(chip.html()).toContain("jev-ring--on");
    chip.onEvent({ nonsense: true });
    expect(chip.html()).toContain("jev-ring--on");
    chip.onEvent({
      ...base,
      state: "armed",
      on: true,
      line: "Jev: on",
      fallback: { active: true },
    });
    expect(chip.html()).toContain("jev-ring--fallback");
  });
});
