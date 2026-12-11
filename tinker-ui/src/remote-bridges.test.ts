import { describe, expect, it, vi } from "vitest";
import { pageIsRemote, viewerBlob } from "./file-in-browser.js";
import {
  nudgeVoice,
  pickVoiceLines,
  startVoicePolling,
  stopVoiceQueue,
  VOICE_MAX_AGE_MS,
} from "./voice-in-browser.js";

const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("file links when the gateway is on another machine (2026-10-15)", () => {
  it("tells a loopback page from a remote one", () => {
    expect(pageIsRemote("127.0.0.1")).toBe(false);
    expect(pageIsRemote("localhost")).toBe(false);
    expect(pageIsRemote("[::1]")).toBe(false);
    expect(pageIsRemote("100.64.0.10")).toBe(true);
    expect(pageIsRemote("raspberrypi")).toBe(true);
  });

  it("renders markdown, sandboxes HTML, keeps a PDF's type", async () => {
    const md = viewerBlob(
      { name: "n.md", mime: "text/markdown", base64: b64("# Hi\n<script>x()</script>") },
      (t) => `<h1>Hi</h1>${t.includes("script") ? "<script>x()</script>" : ""}`,
    );
    expect(md.type).toBe("text/html");
    const mdText = await md.text();
    expect(mdText).toContain("<h1>Hi</h1>");
    expect(mdText).not.toContain("<script>");

    const html = await viewerBlob(
      { name: "p.html", mime: "text/html", base64: b64("<b>x</b>") },
      (t) => t,
    ).text();
    expect(html).toContain('sandbox="allow-scripts allow-popups"');
    expect(html).not.toContain("allow-same-origin");

    expect(viewerBlob({ mime: "application/pdf", base64: b64("%PDF") }, (t) => t).type).toBe(
      "application/pdf",
    );
    expect(viewerBlob({ mime: "text/plain", base64: b64("x") }, (t) => t).type).toBe(
      "text/plain;charset=utf-8",
    );
  });
});

describe("Jarvis voice waits for its own chat tab (2026-11-21)", () => {
  const now = 10_000_000;
  const line = (id: number, session: string, heard = false) => ({
    id: `${id}.wav`,
    session,
    text: "",
    heard,
  });
  const st = (activeSession: string, focused = true) => ({
    activeSession,
    focused,
    now,
    done: new Set<string>(),
  });

  it("says nothing while the page is hidden or unfocused", () => {
    expect(pickVoiceLines([line(now - 5, "agent:main:tinker:a")], st("tinker:a", false))).toEqual(
      [],
    );
  });

  it("holds a line for another chat until that chat is open", () => {
    const lines = [line(now - 5, "agent:main:tinker:b")];
    expect(pickVoiceLines(lines, st("agent:main:tinker:a"))).toEqual([]);
    expect(pickVoiceLines(lines, st("tinker:b")).map((l) => l.id)).toEqual([`${now - 5}.wav`]);
  });

  it("reads every missed line of the chat, oldest first (2026-11-28)", () => {
    const lines = [line(now - 3, "tinker:a"), line(now - 1, "tinker:b"), line(now - 9, "tinker:a")];
    expect(pickVoiceLines(lines, st("tinker:a")).map((l) => l.id)).toEqual([
      `${now - 9}.wav`,
      `${now - 3}.wav`,
    ]);
  });

  it("skips lines already heard on another device and stale ones", () => {
    const lines = [line(now - VOICE_MAX_AGE_MS - 1, "tinker:a"), line(now - 2, "tinker:a", true)];
    expect(pickVoiceLines(lines, st("tinker:a"))).toEqual([]);
  });

  it("a line with no chat plays on whichever chat is open", () => {
    expect(pickVoiceLines([line(now - 1, "")], st("tinker:z")).map((l) => l.id)).toEqual([
      `${now - 1}.wav`,
    ]);
  });

  it("reads the missed lines in order, highlights each, stops when the chat is left", async () => {
    const t0 = Date.now() - 500;
    const lines = [1, 2, 3].map((i) => ({
      id: `${t0 + i}.wav`,
      session: "tinker:a",
      text: `line ${i}`,
      heard: false,
    }));
    let open = "tinker:a";
    const played: string[] = [];
    const shown: (string | null)[] = [];
    const prefetched: string[] = [];
    const stop = startVoicePolling({
      base: "/tinker",
      intervalMs: 10_000,
      activeSession: () => open,
      focused: () => true,
      markHeard: () => undefined,
      fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
      prefetch: (u) => prefetched.push(u),
      onLine: (l) => shown.push(l?.text ?? null),
      play: async (u) => {
        played.push(u);
        if (played.length === 2) open = "tinker:b"; // the owner leaves during line 2
        await new Promise((r) => setTimeout(r, 5));
      },
    });
    // Wait for the reading to end (the null line), not a fixed 60 ms: a loaded Pi missed it (2026-12-07).
    await vi.waitFor(() => expect(shown.at(-1)).toBeNull(), { timeout: 5_000 });
    stop();
    expect(prefetched).toHaveLength(3);
    expect(played).toEqual([1, 2].map((i) => `/tinker/api/jarvis-voice/${t0 + i}.wav`));
    expect(shown).toEqual(["line 1", "line 2", null]);
  });

  it("plays once, marks it heard, and waits for focus to come back", async () => {
    let focused = false;
    const played: string[] = [];
    const heard: string[] = [];
    const id = `${Date.now() - 50}`;
    const stop = startVoicePolling({
      base: "/tinker",
      intervalMs: 1,
      activeSession: () => "agent:main:tinker:a",
      focused: () => focused,
      markHeard: (ids) => heard.push(...ids),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          lines: [{ id: `${id}.wav`, session: "tinker:a", text: "hi", heard: false }],
        }),
      }),
      play: (u) => played.push(u),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(played).toEqual([]);
    focused = true;
    nudgeVoice();
    await new Promise((r) => setTimeout(r, 30));
    stop();
    expect(played).toEqual([`/tinker/api/jarvis-voice/${id}.wav`]);
    expect(heard).toEqual([`${id}.wav`]);
  });
});

describe("voice queue timing, stop and switches (2026-12-01)", () => {
  const mk = (n: number, session = "tinker:a") => {
    const t0 = Date.now() - 500;
    return Array.from({ length: n }, (_, i) => ({
      id: `${t0 + i + 1}.wav`,
      session,
      text: `line ${i + 1}`,
      heard: false,
    }));
  };
  const base = (lines: ReturnType<typeof mk>, extra: Record<string, unknown> = {}) => ({
    base: "/tinker",
    intervalMs: 10_000,
    activeSession: () => "tinker:a",
    focused: () => true,
    fetchImpl: async () => ({ ok: true, json: async () => ({ lines }) }),
    ...extra,
  });

  it("waits openDelayMs after the chat opens before the first line", async () => {
    const played: number[] = [];
    const t = Date.now();
    const stop = startVoicePolling({
      ...base(mk(1)),
      markHeard: () => undefined,
      openDelayMs: 150,
      play: async () => {
        played.push(Date.now() - t);
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(played).toEqual([]);
    await new Promise((r) => setTimeout(r, 250));
    stop();
    expect(played).toHaveLength(1);
    expect(played[0]).toBeGreaterThanOrEqual(140);
  });

  it("stop silences the line and drops the rest of the chat's lines everywhere", async () => {
    const played: string[] = [];
    const heard: string[] = [];
    const shown: (string | null)[] = [];
    let release: () => void = () => undefined;
    const lines = mk(3);
    const stop = startVoicePolling({
      ...base(lines),
      markHeard: (ids: string[]) => heard.push(...ids),
      onLine: (l: { text: string } | null) => shown.push(l?.text ?? null),
      play: (u: string) => {
        played.push(u);
        return new Promise<void>((r) => (release = r));
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    stopVoiceQueue();
    release();
    await new Promise((r) => setTimeout(r, 30));
    stop();
    expect(played).toHaveLength(1);
    expect([...heard].sort()).toEqual(lines.map((l) => l.id).sort());
    expect(shown[shown.length - 1]).toBeNull();
  });

  it("speaks while unfocused only with the away switch on", async () => {
    const run = async (away: boolean) => {
      const played: string[] = [];
      const stop = startVoicePolling({
        ...base(mk(1)),
        focused: () => false,
        away: () => away,
        markHeard: () => undefined,
        play: (u: string) => played.push(u),
      });
      await new Promise((r) => setTimeout(r, 30));
      stop();
      return played.length;
    };
    expect(await run(false)).toBe(0);
    expect(await run(true)).toBe(1);
  });

  it("reads nothing while the speaker button is off", async () => {
    const played: string[] = [];
    const stop = startVoicePolling({
      ...base(mk(2)),
      enabled: () => false,
      markHeard: () => undefined,
      play: (u: string) => played.push(u),
    });
    await new Promise((r) => setTimeout(r, 30));
    stop();
    expect(played).toEqual([]);
  });

  it("skips a line another device claimed first", async () => {
    const lines = mk(2);
    const played: string[] = [];
    const stop = startVoicePolling({
      ...base(lines),
      markHeard: async (ids: string[]) => ({
        ok: true,
        already: ids[0] === lines[0].id ? ids : [],
      }),
      play: (u: string) => played.push(u),
    });
    await new Promise((r) => setTimeout(r, 30));
    stop();
    expect(played).toEqual([`/tinker/api/jarvis-voice/${lines[1].id}`]);
  });
});
