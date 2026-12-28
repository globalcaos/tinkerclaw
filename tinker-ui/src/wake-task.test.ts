import { describe, expect, it } from "vitest";
import {
  agentRowBody,
  FROM_MARK,
  hasFromLine,
  reportTask,
  reportTicketKey,
  soleTicketKey,
  stripTaskLine,
  ticketKeysOf,
} from "./wake-task.js";

// FORK 2026-12-06 (report open, round 3; tinker-ui.md §5.8BM) — a ticket's wake may name its ticket on a `⟦FROM⟧`
// line (lane BACK's contract C7). The page reads the key and never draws the line.

const KEY = "agent:main:tinker:abc123";
const HEAD = "⟦AGENT:📦 Parts order⟧ turn finished, continue";

describe("reportTicketKey", () => {
  it("reads a good key, the line before or after the task line, or alone", () => {
    expect(reportTicketKey(`${HEAD}\n⟦FROM⟧ ${KEY}`)).toBe(KEY);
    expect(reportTicketKey(`${HEAD}\n⟦FROM⟧ ${KEY}\n⟦TASK⟧ find a supplier`)).toBe(KEY);
    expect(reportTicketKey(`${HEAD}\n⟦TASK⟧ find a supplier\n⟦FROM⟧ ${KEY}`)).toBe(KEY);
    expect(reportTicketKey(`${HEAD}\n  ⟦FROM⟧   ${KEY}  `)).toBe(KEY);
  });

  it('is "" for a bad key, a row with no line, and a row that only quotes the mark mid-line', () => {
    expect(reportTicketKey(HEAD)).toBe("");
    expect(reportTicketKey(`${HEAD}\n⟦FROM⟧ tinker:abc123`)).toBe(""); // not the long form
    expect(reportTicketKey(`${HEAD}\n⟦FROM⟧ agent:main:x y`)).toBe(""); // a blank in it
    expect(reportTicketKey(`${HEAD}\n⟦FROM⟧ agent:main:<b>`)).toBe("");
    expect(reportTicketKey(`${HEAD}\n⟦FROM⟧ agent:${"a".repeat(121)}`)).toBe("");
    expect(reportTicketKey(`${HEAD}\n⟦FROM⟧ `)).toBe("");
    expect(reportTicketKey(`${HEAD}\nThe line ⟦FROM⟧ ${KEY} is quoted here.`)).toBe("");
    expect(hasFromLine(`${HEAD}\nThe line ⟦FROM⟧ ${KEY} is quoted here.`)).toBe(false);
    expect(hasFromLine(`${HEAD}\n⟦FROM⟧ bad`)).toBe(true);
  });

  it("the first ⟦FROM⟧ line counts", () => {
    expect(reportTicketKey(`${HEAD}\n⟦FROM⟧ ${KEY}\n⟦FROM⟧ agent:main:other`)).toBe(KEY);
  });
});

describe("both mark lines are taken out", () => {
  it("stripTaskLine takes out the ⟦TASK⟧ and the ⟦FROM⟧ lines, and nothing else", () => {
    expect(stripTaskLine(`${HEAD}\n⟦FROM⟧ ${KEY}\n⟦TASK⟧ the task`)).toBe(HEAD);
    expect(stripTaskLine(`${HEAD}\n⟦TASK⟧ the task\n⟦FROM⟧ ${KEY}`)).toBe(HEAD);
    expect(stripTaskLine(`${HEAD}\n⟦FROM⟧ ${KEY}\nmore`)).toBe(`${HEAD}\nmore`);
    expect(stripTaskLine(`a\nquoted ⟦FROM⟧ mid-line`)).toBe(`a\nquoted ⟦FROM⟧ mid-line`);
    expect(stripTaskLine("a\nb")).toBe("a\nb");
  });

  it("agentRowBody in the four cases: neither, task, from, both", () => {
    expect(agentRowBody("turn finished, continue")).toBe("turn finished, continue");
    expect(agentRowBody("turn finished, continue\n⟦TASK⟧ find a supplier")).toBe(
      "finished: find a supplier",
    );
    expect(agentRowBody(`turn finished, continue\n⟦FROM⟧ ${KEY}`)).toBe("turn finished, continue");
    expect(agentRowBody(`turn finished, continue\n⟦FROM⟧ ${KEY}\n⟦TASK⟧ find a supplier`)).toBe(
      "finished: find a supplier",
    );
    expect(agentRowBody(`turn finished, continue\n⟦TASK⟧ find a supplier\n⟦FROM⟧ ${KEY}`)).toBe(
      "finished: find a supplier",
    );
    // 2026-12-21: a turn an error cut is not drawn as finished.
    expect(
      agentRowBody(`turn cut, not finished\n⟦FROM⟧ ${KEY}\n⟦TASK⟧ find a supplier\n— why`),
    ).toBe("cut, not finished: find a supplier\n— why");
    for (const body of [
      `turn finished, continue\n⟦FROM⟧ ${KEY}`,
      `turn finished, continue\n⟦FROM⟧ ${KEY}\n⟦TASK⟧ x`,
      `turn finished, continue\n⟦FROM⟧ bad key`,
    ]) {
      expect(agentRowBody(body)).not.toContain(FROM_MARK);
      expect(agentRowBody(body)).not.toContain("agent:main");
    }
  });

  it("the ⟦FROM⟧ line does not change the task line", () => {
    expect(reportTask(`${HEAD}\n⟦FROM⟧ ${KEY}\n⟦TASK⟧ find a supplier`)).toBe("find a supplier");
    expect(reportTask(`${HEAD}\n⟦FROM⟧ ${KEY}`)).toBe("");
  });
});

// FORK 2026-12-28 (unsorted wakes)
describe("soleTicketKey", () => {
  const A = "agent:main:tinker:mxparts1";
  const B = "agent:main:tinker:mxlunch1";
  it("names the ticket when every ⟦FROM⟧ line names it, and nothing for several tickets or none", () => {
    expect(soleTicketKey(`turn finished, continue\n⟦FROM⟧ ${A}\n⟦TASK⟧ go`)).toBe(A);
    expect(soleTicketKey(`⟦FROM⟧ ${A}\n\nturn finished, continue\n⟦FROM⟧ ${A}`)).toBe(A);
    expect(soleTicketKey(`⟦FROM⟧ ${A}\n\n⟦FROM⟧ ${B}`)).toBe("");
    expect(soleTicketKey("turn finished, continue")).toBe("");
    expect(soleTicketKey("⟦FROM⟧ not-a-key")).toBe("");
  });
});

// FORK 2026-12-28 (joined wakes): the gateway joins wakes of different tickets that waited together into one row.
describe("a joined row of several tickets' wakes", () => {
  const A = "agent:main:tinker:mxparts1";
  const B = "agent:main:tinker:mxlunch1";
  const joined = `turn finished, continue\n⟦FROM⟧ ${A}\n\n[Sun 2026-12-27 15:26 GMT+1] ⟦AGENT:🍝 Lunch⟧ turn finished, continue\n⟦FROM⟧ ${B}\n⟦TASK⟧ Book a table`;
  it("ticketKeysOf lists every good key once, in order", () => {
    expect(ticketKeysOf(`${joined}\n\n⟦FROM⟧ ${A}\n⟦FROM⟧ tinker:short`)).toEqual([A, B]);
    expect(ticketKeysOf("no wake here")).toEqual([]);
  });
  it("the first wake never borrows the next wake's task", () => {
    expect(reportTask(joined)).toBe("");
  });
  it("each later wake reads '<label> finished: <its task>', never its raw head", () => {
    const body = agentRowBody(joined);
    expect(body).toBe("turn finished, continue\n🍝 Lunch finished: Book a table");
    expect(body).not.toContain("⟦");
  });
});
