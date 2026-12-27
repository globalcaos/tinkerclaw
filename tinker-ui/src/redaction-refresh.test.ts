import { describe, expect, it } from "vitest";
import { DEFAULT_HISTORY_RECONCILE_DEPS, reconcileHistoryIntoPage } from "./history-reconcile.js";
import {
  applyRedactedRows,
  learnRedaction,
  makeRedactionGate,
  showsNewRedaction,
} from "./redaction-refresh.js";

// Every key and label here is invented.
const KEY = "FAKEkeyABCDEFGHIJKLMNOP0123";
const LABEL = "[[SECRET:abcdefgh]]";
const LABEL2 = "[[SECRET:zyxwvuts]]";
type Row = Record<string, unknown>;
const srv = (id: string, role: string, text: string, extra: Row = {}): Row => ({
  role,
  content: [{ type: "text", text }],
  __openclaw: { id, seq: 1 },
  ...extra,
});
const INJECTED = "\n\n---\n\n<active_recipe>do the thing, step # 1</active_recipe>";
/** What app.ts does to a server row when it first writes it (normalizeHistoryRenderBlocks +
 *  reconstructInjectionFields), reduced to the two changes these tests need. */
function settle(raw: Row): Row {
  const row = structuredClone(raw);
  const blocks = row.content as Array<Row>;
  for (const b of blocks) {
    if (b.type === "toolCall") {
      b.type = "tool_use";
      b.input = b.arguments;
    }
  }
  const first = blocks.find((b) => b.type === "text");
  if (row.role === "user" && first && String(first.text).includes(INJECTED)) {
    row._fullPrompt = first.text;
    row._injectedLabel = "recipe instructions";
    first.text = String(first.text).split(INJECTED)[0];
  }
  return row;
}

describe("applyRedactedRows", () => {
  it("replaces the text of a server row the page holds, in place, and nothing else", () => {
    const held = srv("b", "user", "my code " + KEY);
    const page: unknown[] = [srv("a", "user", "hello"), held, srv("c", "assistant", "ok")];
    const n = applyRedactedRows(page, [
      srv("a", "user", "hello"),
      srv("b", "user", "my code " + LABEL),
      srv("c", "assistant", "ok"),
    ]);
    expect(n).toBe(1);
    expect(page.length).toBe(3);
    expect(JSON.stringify(page)).not.toContain(KEY);
    expect(JSON.stringify(page[1])).toContain(LABEL);
    expect(page[1]).toBe(held); // the same object: every holder of the row sees the new text
  });

  it("today's refresh path (gap-fill) adds nothing and leaves the old text: why this module exists", () => {
    const page: unknown[] = [srv("b", "user", "my code " + KEY)];
    const r = reconcileHistoryIntoPage(
      page,
      [srv("b", "user", "my code " + LABEL)],
      DEFAULT_HISTORY_RECONCILE_DEPS,
    );
    expect(r.added.length).toBe(0);
    expect(JSON.stringify(page)).toContain(KEY);
  });

  it("finds the page's own prompt bubble by its send id", () => {
    const bubble = {
      role: "user",
      content: "my code " + KEY,
      _clientMsgId: "send-1",
      _local: true,
    };
    const page: unknown[] = [bubble];
    const n = applyRedactedRows(page, [
      srv("x", "user", "my code " + LABEL, { idempotencyKey: "send-1" }),
    ]);
    expect(n).toBe(1);
    expect(JSON.stringify(page[0])).not.toContain(KEY);
    expect((page[0] as Row)._local).toBe(true); // the page's own fields stay
  });

  it("adds no row the page lacks and removes none (no hole, no double)", () => {
    const page: unknown[] = [srv("a", "user", "hello")];
    expect(applyRedactedRows(page, [srv("a", "user", "hello"), srv("z", "user", "newer")])).toBe(0);
    expect(page.length).toBe(1);
  });

  // The page shapes a row once, when it first writes it (tool blocks renamed, an injected prompt
  // folded away). A held row therefore never equals its raw server row, redaction or not.
  it("leaves alone a row that differs from the server's only in shape", () => {
    const raw = srv("t", "assistant", "running it", {
      content: [
        { type: "text", text: "running it" },
        { type: "toolCall", name: "Bash", arguments: { command: "ls # all" } },
      ],
    });
    const held = settle(raw);
    const before = JSON.stringify(held);
    expect(applyRedactedRows([held], [raw])).toBe(0); // no shaping given: the raw row is compared
    expect(applyRedactedRows([held], [raw], { settle })).toBe(0);
    expect(JSON.stringify(held)).toBe(before);
  });

  it("leaves alone a prompt whose injected block the page folded away", () => {
    const raw = srv("p", "user", "do # it" + INJECTED);
    const held = settle(raw);
    const before = JSON.stringify(held);
    expect(applyRedactedRows([held], [raw], { settle })).toBe(0);
    expect(JSON.stringify(held)).toBe(before);
  });

  it("leaves alone the page's own bubble when only the injected block the server stored differs", () => {
    const bubble: Row = { role: "user", content: "do # it", _clientMsgId: "send-0" };
    const before = JSON.stringify(bubble);
    const n = applyRedactedRows(
      [bubble],
      [srv("x", "user", "do # it" + INJECTED, { idempotencyKey: "send-0" })],
      { settle },
    );
    expect(n).toBe(0);
    expect(JSON.stringify(bubble)).toBe(before);
  });

  it("writes the server row as a first write shapes it, tool blocks included", () => {
    const rawOld = srv("t", "assistant", "", {
      content: [
        { type: "text", text: "saving " + KEY },
        { type: "toolCall", name: "Bash", arguments: { command: "echo " + KEY } },
      ],
    });
    const held = settle(rawOld);
    const rawNew = structuredClone(rawOld);
    const blocks = rawNew.content as Array<Row>;
    blocks[0].text = "saving " + LABEL;
    blocks[1].arguments = { command: "echo " + LABEL };
    expect(applyRedactedRows([held], [rawNew], { settle })).toBe(1);
    const got = held.content as Array<Row>;
    expect(got[1].type).toBe("tool_use"); // not the raw `toolCall`, which the renderer does not know
    expect((got[1].input as Row).command).toBe("echo " + LABEL);
    expect(JSON.stringify(held)).not.toContain(KEY);
  });

  it("replaces the folded full prompt too, or the next merge would write the key back from it", () => {
    const held = settle(srv("p", "user", "my code " + KEY + INJECTED));
    expect(held._fullPrompt).toContain(KEY);
    const n = applyRedactedRows([held], [srv("p", "user", "my code " + LABEL + INJECTED)], {
      settle,
    });
    expect(n).toBe(1);
    expect(JSON.stringify(held)).not.toContain(KEY);
    expect(held._fullPrompt).toBe("my code " + LABEL + INJECTED);
    expect((held.content as Array<Row>)[0].text).toBe("my code " + LABEL);
  });

  it("drops a full prompt the page made itself when the server row has none", () => {
    const bubble: Row = {
      role: "user",
      content: "my code " + KEY,
      _fullPrompt: "my code " + KEY + "\n\n---\n\nclient block",
      _clientMsgId: "send-2",
    };
    applyRedactedRows(
      [bubble],
      [srv("x", "user", "my code " + LABEL, { idempotencyKey: "send-2" })],
    );
    expect(JSON.stringify(bubble)).not.toContain(KEY);
    expect("_fullPrompt" in bubble).toBe(false);
  });

  it("takes the fields a first write adds when the row lacks them, and keeps the ones it has", () => {
    const bubble: Row = { role: "user", content: "my code " + KEY, _clientMsgId: "send-3" };
    applyRedactedRows(
      [bubble],
      [srv("x", "user", "my code " + LABEL + INJECTED, { idempotencyKey: "send-3" })],
      { settle },
    );
    expect(bubble._injectedLabel).toBe("recipe instructions");
    expect(bubble._clientMsgId).toBe("send-3");
  });

  it("sees a second redaction of a row that already shows a label (a wider rule, a new label)", () => {
    const held = srv(
      "u",
      "user",
      "https://h.example/p?a=1&code=" + LABEL + "&sig=FAKEsigFAKEsigFAKE",
    );
    expect(applyRedactedRows([held], [srv("u", "user", "https://h.example/p?" + LABEL2)])).toBe(1);
    expect((held.content as Array<Row>)[0].text).toBe("https://h.example/p?" + LABEL2);
  });

  it("sees a short secret written over with # characters", () => {
    const held = srv("s", "user", "password: hunter2");
    expect(applyRedactedRows([held], [srv("s", "user", "password: #######")])).toBe(1);
    expect((held.content as Array<Row>)[0].text).toBe("password: #######");
  });

  it("leaves alone a row whose text differs with no redaction in it", () => {
    const held = srv("d", "assistant", "the long answer, as the page holds it");
    expect(applyRedactedRows([held], [srv("d", "assistant", "the long answer")])).toBe(0);
    expect((held.content as Array<Row>)[0].text).toBe("the long answer, as the page holds it");
  });

  it("changes nothing on a second pass", () => {
    const page: unknown[] = [srv("b", "user", "my code " + KEY)];
    const incoming = [srv("b", "user", "my code " + LABEL)];
    expect(applyRedactedRows(page, incoming, { sweep: true })).toBe(1);
    expect(applyRedactedRows(page, incoming, { sweep: true })).toBe(0);
  });

  it("skips a row the merge has just written (the page row IS the server row)", () => {
    const row = srv("n", "user", "my code " + LABEL + INJECTED);
    expect(applyRedactedRows([row], [row], { settle })).toBe(0);
    expect("_fullPrompt" in row).toBe(false);
  });
});

// A row the page watched being written (the agent's tool calls, its answer) has no transcript
// identity, so nothing pairs it with a server row. What was removed from a paired row is removed
// from those rows as the same text.
describe("applyRedactedRows, rows the page wrote itself", () => {
  const livePage = (): Row[] => [
    { role: "user", content: "store " + KEY + " please", _clientMsgId: "send-9" },
    {
      role: "assistant",
      content: [
        { type: "tool_use", name: "Bash", input: { command: "echo K=" + KEY + " >> .env" } },
      ],
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Saved " + KEY + "." }],
      _bubbleEndedAt: 5,
    },
  ];
  const incoming = [srv("x", "user", "store " + LABEL + " please", { idempotencyKey: "send-9" })];

  it("replaces the learnt value in them when asked to sweep", () => {
    const page = livePage();
    expect(applyRedactedRows(page, incoming, { sweep: true })).toBe(3);
    expect(JSON.stringify(page)).not.toContain(KEY);
    const tool = (page[1].content as Array<Row>)[0];
    expect((tool.input as Row).command).toBe("echo K=" + LABEL + " >> .env");
    expect((page[2].content as Array<Row>)[0].text).toBe("Saved " + LABEL + ".");
    expect(page[2]._bubbleEndedAt).toBe(5);
  });

  it("leaves them alone without the sweep (a turn is being written)", () => {
    const page = livePage();
    expect(applyRedactedRows(page, incoming)).toBe(1);
    expect(JSON.stringify(page[1])).toContain(KEY);
    expect(JSON.stringify(page[2])).toContain(KEY);
  });

  it("learns nothing from a prompt with two labels: where one value ends is not known", () => {
    const page: Row[] = [
      { role: "user", content: "a " + KEY + " b " + KEY + "x", _clientMsgId: "send-8" },
      { role: "assistant", content: [{ type: "text", text: "Saved " + KEY + "." }] },
    ];
    const n = applyRedactedRows(
      page,
      [srv("x", "user", "a " + LABEL + " b " + LABEL2, { idempotencyKey: "send-8" })],
      { sweep: true },
    );
    expect(n).toBe(1);
    expect(JSON.stringify(page[1])).toContain(KEY);
  });
});

describe("learnRedaction", () => {
  it("reads the removed value off a text with one label", () => {
    expect(learnRedaction("x=" + KEY + "&y", "x=" + LABEL + "&y")).toEqual([KEY, LABEL]);
    expect(learnRedaction("x=" + KEY, "x=" + LABEL)).toEqual([KEY, LABEL]);
  });
  it("gives nothing when the texts do not line up around the label", () => {
    expect(learnRedaction("other text " + KEY, "x=" + LABEL)).toBeNull();
    expect(learnRedaction("x=" + KEY + "&y", "x=" + LABEL + "&z")).toBeNull();
  });
  it("gives nothing for a value shorter than a label (the scrubber writes # for those)", () => {
    expect(learnRedaction("x=short", "x=" + LABEL)).toBeNull();
  });
  it("gives nothing when the label was already there", () => {
    expect(learnRedaction("x=" + LABEL, "x=" + LABEL)).toBeNull();
  });
});

describe("showsNewRedaction", () => {
  it("is true for a label the page does not hold, and for more # fill", () => {
    expect(showsNewRedaction("a " + LABEL, "a key")).toBe(true);
    expect(showsNewRedaction("a " + LABEL2, "a " + LABEL)).toBe(true);
    expect(showsNewRedaction("pw #####", "pw abcde")).toBe(true);
  });
  it("is false when the page shows the same labels and as much # fill", () => {
    expect(showsNewRedaction("a " + LABEL, "b " + LABEL + " c")).toBe(false);
    expect(showsNewRedaction("# title", "# title, longer")).toBe(false);
    expect(showsNewRedaction("plain", "other")).toBe(false);
  });
});

describe("makeRedactionGate (the 2026-08-05 rule: no history write under a live turn)", () => {
  it("waits while the session is busy, schedules ONE retry for repeated events, runs once it is quiet", () => {
    let busy = true;
    const ran: string[] = [];
    const timers: Array<() => void> = [];
    const gate = makeRedactionGate({
      isBusy: () => busy,
      run: (k) => ran.push(k),
      schedule: (fn) => timers.push(fn),
      retryMs: 15_000,
    });
    gate("agent:main:tinker:x");
    gate("agent:main:tinker:x");
    expect(ran).toEqual([]);
    expect(timers.length).toBe(1);
    timers.shift()!();
    expect(ran).toEqual([]);
    expect(timers.length).toBe(1);
    busy = false;
    timers.shift()!();
    expect(ran).toEqual(["agent:main:tinker:x"]);
    expect(timers.length).toBe(0);
  });

  it("runs at once when the session is quiet", () => {
    const ran: string[] = [];
    const gate = makeRedactionGate({
      isBusy: () => false,
      run: (k) => ran.push(k),
      schedule: () => {},
      retryMs: 1,
    });
    gate("k");
    expect(ran).toEqual(["k"]);
  });
});

describe("an answer the gateway replaced after the page drew it", () => {
  const OLD = "The timing run is still recording and the report comes after six.";
  const NOTE = "(Withdrawn: no tool result showed it.)";
  const incoming = [srv("x", "assistant", NOTE, { supersedes: [OLD] })];

  it("swaps the text in a streamed row that has no identity, and leaves the prompt alone", () => {
    const page: Row[] = [
      { role: "user", content: `You said: ${OLD}` },
      { role: "assistant", content: [{ type: "text", text: `Looking.${OLD}` }] },
      { role: "assistant", content: OLD },
    ];
    expect(applyRedactedRows(page, incoming, { sweep: true })).toBe(2);
    expect(JSON.stringify(page[1])).toContain(`Looking.${NOTE}`);
    expect(page[2].content).toBe(NOTE);
    expect(page[0].content).toContain(OLD);
    expect(applyRedactedRows(page, incoming, { sweep: true })).toBe(0);
  });

  it("waits while a turn is being written", () => {
    const page: Row[] = [{ role: "assistant", content: OLD }];
    expect(applyRedactedRows(page, incoming, {})).toBe(0);
    expect(page[0].content).toBe(OLD);
  });
});
