import { describe, expect, it } from "vitest";
import { BTW_OVER_WAIT_MS, createBtwOpenLog } from "./btw-open-log.js";
import { closePdfReader, pdfReaderOpen, showPageOver, showPdfReader } from "./phone/pdf-reader.js";

function rig(opts: { inApp?: boolean } = {}) {
  let t = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const removed = new Map<Element, () => void>();
  const lines: string[] = [];
  const leave: (() => void)[] = [];
  const state = {
    chat: "agent:main:tinker:a" as string | null,
    draft: "half a reply",
    layer: false,
  };
  const log = createBtwOpenLog({
    chatKey: () => state.chat,
    draft: () => state.draft,
    inApp: () => opts.inApp ?? true,
    report: (d) => lines.push(d),
    now: () => t,
    setTimer: (fn, ms) => timers.push({ at: t + ms, fn }),
    layerOpen: () => state.layer,
    onRemoved: (layer, cb) => removed.set(layer, cb),
    onLeave: (cb) => leave.push(cb),
  });
  const advance = (ms: number) => {
    t += ms;
    for (const x of timers.splice(0)) {
      if (x.at <= t) x.fn();
      else timers.push(x);
    }
  };
  const close = (layer: Element) => removed.get(layer)?.();
  return { log, lines, state, advance, close, leave };
}

const layer = () => ({}) as Element;
const ZEN = "/zen/?card=c1";
const ZEN_ABS = "http://127.0.0.1:18795/zen/?card=c1";

describe("btw-open-log", () => {
  it("in the app: open over the chat, then Back to the same chat and draft", () => {
    const r = rig();
    const l = layer();
    r.log.opened(ZEN);
    r.advance(200);
    r.log.over(l, ZEN_ABS);
    r.advance(BTW_OVER_WAIT_MS);
    r.close(l);
    expect(r.lines).toEqual([
      "step=open over=yes inApp=yes",
      "step=back toChat=yes sameChat=yes draftKept=yes",
    ]);
  });

  it("says no when the chat or the draft changed while the page was over it", () => {
    const r = rig();
    const l = layer();
    r.log.opened(ZEN);
    r.log.over(l, ZEN_ABS);
    r.state.draft = "";
    r.close(l);
    expect(r.lines.at(-1)).toBe("step=back toChat=yes sameChat=yes draftKept=no");
  });

  it("an Open that did not land over the chat is recorded as elsewhere (a new tab on a computer)", () => {
    const r = rig({ inApp: false });
    r.log.opened(ZEN);
    r.advance(BTW_OVER_WAIT_MS);
    expect(r.lines).toEqual(["step=open over=no inApp=no"]);
  });

  it("a page laid over the chat without a by-the-way Open is not counted", () => {
    const r = rig();
    r.log.over(layer(), ZEN_ABS);
    r.log.opened(ZEN);
    r.log.over(layer(), "/zen/?card=other"); // another page of ours: not that Open
    r.advance(BTW_OVER_WAIT_MS + 1);
    r.log.over(layer(), ZEN_ABS); // too late for that Open
    expect(r.lines).toEqual(["step=open over=no inApp=yes"]);
  });

  it("never sends the draft or the chat key", () => {
    const r = rig();
    const l = layer();
    r.log.opened(ZEN);
    r.log.over(l, ZEN_ABS);
    r.close(l);
    for (const line of r.lines) {
      expect(line).not.toContain("half a reply");
      expect(line).not.toContain("agent:main");
      expect(line).toMatch(/^step=(open|back)( [a-zA-Z]+=(yes|no))+$/);
    }
  });

  it("a layer replaced by another page (a PDF over the chat) is not a return to the chat", () => {
    const r = rig();
    const l = layer();
    r.log.opened(ZEN);
    r.log.over(l, ZEN_ABS);
    r.state.layer = true; // showPdfReader removed it and laid its own
    r.close(l);
    expect(r.lines.at(-1)).toBe("step=back toChat=no sameChat=yes draftKept=yes");
  });

  it("the page being left before the layer came is recorded at once (no timer needed)", () => {
    const r = rig();
    r.log.opened(ZEN);
    r.leave.forEach((cb) => cb());
    r.advance(BTW_OVER_WAIT_MS);
    expect(r.lines).toEqual(["step=open over=no left=yes inApp=yes"]);
  });

  it("real layers: a nested page closes first, then Back reports; a PDF replacing it is toChat=no", async () => {
    const flush = () => new Promise((r) => setTimeout(r, 0));
    const lines: string[] = [];
    const log = createBtwOpenLog({
      chatKey: () => "k",
      draft: () => "d",
      inApp: () => true,
      report: (d) => lines.push(d),
      layerOpen: () => pdfReaderOpen(),
      onLeave: () => {},
      setTimer: () => 0,
    });
    log.opened(ZEN);
    log.over(showPageOver(ZEN_ABS), ZEN_ABS);
    showPageOver("/pdf/inner"); // a PDF opened from inside Zen Mail lies over it
    closePdfReader();
    await flush();
    expect(lines).toEqual(["step=open over=yes inApp=yes"]); // the Zen layer is still there
    closePdfReader();
    await flush();
    expect(lines.at(-1)).toBe("step=back toChat=yes sameChat=yes draftKept=yes");

    log.opened(ZEN);
    log.over(showPageOver(ZEN_ABS), ZEN_ABS);
    showPdfReader("/pdf/late"); // removes every layer, lays its own
    await flush();
    expect(lines.at(-1)).toBe("step=back toChat=no sameChat=yes draftKept=yes");
    closePdfReader();
  });
});
