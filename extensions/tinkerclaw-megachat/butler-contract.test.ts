import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { slaveContractFor } from "../tinkerclaw-prefrontal/slave-contract.js";
import {
  butlerContractBlock,
  butlerContractFor,
  butlerViewOf,
  defaultTicketToolPath,
  MASTER_SHEET_FILE,
  MASTER_SHEET_MAX_CHARS,
  MASTER_SHEET_REFRESHER,
  readDesk,
  readMasterSheet,
  refreshMasterSheet,
  STANDING_RULES_FILE,
  ticketContractFor,
} from "./butler-contract.js";
import { LINK_KINDS } from "./lib/task-cards.mjs";

// The shared vectors of "root and ticket: one definition" (the gateway's tab-chain-contract.areas test uses the same).
const deskTabs = [
  { id: "t-root", sessionKey: "agent:main:tinker:root1", title: "Garden" },
  { id: "t-a", sessionKey: "tinker:tka", title: "Beds" },
  { id: "t-b", sessionKey: "agent:main:tinker:tkb", title: "Tools" },
  { id: "t-oth", sessionKey: "agent:main:tinker:oth", title: "Engine" },
  { id: "tab-main", sessionKey: "agent:main:main", title: "Home" },
  { id: "t-loose", sessionKey: "agent:main:tinker:loose", title: "Loose" },
  { id: "t-groot", sessionKey: "agent:main:tinker:groot", title: "Garage" },
];
const book = {
  v: 1,
  at: 1,
  on: true,
  areas: [
    { id: "main", name: "Main", icon: "H" },
    { id: "garden", name: "Garden", icon: "G" },
    { id: "garage", name: "Garage", icon: "W" },
  ],
  tabs: { "t-root": "garden", "t-a": "garden", "t-oth": "garage", "t-groot": "garage" } as Record<
    string,
    string
  >,
  chats: {
    "agent:main:tinker:root1": "garden",
    "agent:main:tinker:tkb": "garden",
    "agent:main:tinker:asleep": "garden",
    "agent:main:tinker:oth": "garage",
    "agent:main:tinker:groot": "garage",
    "agent:main:tinker:gasleep": "garage",
  } as Record<string, string>,
  roots: {
    garden: "agent:main:tinker:root1",
    garage: "tinker:groot",
    ghost: "agent:main:tinker:ghostroot",
  } as Record<string, string>,
};
const requests = {
  requests: [
    {
      id: "aaaaaaaaaaaa",
      op: "ticket",
      masterKey: "agent:main:tinker:root1",
      slaveKey: "agent:main:tinker:new1",
      title: "New",
    },
    {
      id: "bbbbbbbbbbbb",
      op: "ticket",
      masterKey: "agent:main:tinker:root1",
      slaveKey: "agent:main:tinker:gasleep",
    },
    {
      id: "cccccccccccc",
      op: "ticket",
      masterKey: "agent:main:tinker:root1",
      slaveKey: "agent:main:tinker:loose",
    },
    {
      id: "dddddddddddd",
      op: "ticket",
      masterKey: "agent:main:tinker:root1",
      slaveKey: "agent:main:main",
    },
    {
      id: "eeeeeeeeeeee",
      op: "ticket",
      masterKey: "agent:main:tinker:root1",
      slaveKey: "tinker:groot",
    },
    {
      id: "ffffffffffff",
      op: "ticket",
      masterKey: "agent:main:tinker:ghostroot",
      slaveKey: "agent:main:tinker:new2",
    },
    {
      id: "111111111111",
      op: "link",
      masterKey: "agent:main:tinker:root1",
      slaveKey: "agent:main:tinker:new3",
    },
  ],
};

const K = (s: string) => `agent:main:tinker:${s}`;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "butler-contract-"));
  dirs.push(dir);
  return dir;
}

/** A stand-in for scripts/openclaw-ticket.mjs (the ticket tool lives in another lane). */
function tempTool(): string {
  const p = path.join(tempDir(), "scripts", "openclaw-ticket.mjs");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "// stand-in\n");
  return p;
}

type DeskOpts = {
  bookChoice?: string;
  requests?: unknown | null;
  chains?: unknown[];
  tabs?: unknown[];
};

function writeDesk(opts: DeskOpts = {}): string {
  const dir = tempDir();
  const choices: Record<string, string> = {
    "areas:book": opts.bookChoice ?? JSON.stringify(book),
  };
  if (opts.chains) {
    choices["loop:chains"] = JSON.stringify(opts.chains);
  }
  const desk = path.join(dir, "tinker-ui-state.json");
  fs.writeFileSync(desk, JSON.stringify({ tabs: opts.tabs ?? deskTabs, choices }));
  if (opts.requests !== null) {
    fs.writeFileSync(
      path.join(dir, "chain-requests.json"),
      JSON.stringify(opts.requests === undefined ? requests : opts.requests),
    );
  }
  return desk;
}

/** The lines under "Tickets now". */
function ticketLines(block: string): string[] {
  const lines = block.split("\n");
  return lines.slice(
    lines.indexOf("Tickets now") + 1,
    lines.indexOf("What you know of him now") - 1,
  );
}

const tool = tempTool();

describe("butler contract", () => {
  const desk = writeDesk();

  it("gives root1 the Garden block with exactly its four tickets, open ones first", () => {
    const c = butlerContractFor("agent:main:tinker:root1", desk, tool);
    expect(c).not.toBeNull();
    expect(c!.areaId).toBe("garden");
    expect(c!.tickets).toBe(4);
    expect(c!.inChain).toBe(false);
    expect(c!.block.split("\n")[0]).toBe('<butler_contract area="Garden">');
    expect(c!.block).toContain('the chat the owner talks to by default for "Garden".');
    expect(ticketLines(c!.block)).toEqual([
      `${K("tka")} · Beds · open`,
      `${K("tkb")} · Tools · open`,
      `${K("asleep")} · asleep`,
      `${K("new1")} · New · asleep`,
    ]);
  });

  // 2026-12-17: a ticket filed a GitLab deploy-key question on the panel and the owner sent it back. Repo
  // plumbing (a remote, a deploy key, how a copy updates) is decided by the agents, never a panel item.
  it("keeps repo plumbing off the panel", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    expect(block).toContain("repo plumbing (a remote, a deploy key, how a copy updates)");
  });

  // 2026-12-17: an answer typed on a panel card about one judge's fallback model was split into a "standing order"
  // and briefed to a second ticket as a reroute of all light model work, with a new card. The owner narrowed it back
  // to the card's subject 48 minutes later. Rule 2b's "general order" had given the split a name.
  it("keeps his answer on a card inside that card's subject (rule 2c), and 2b's general order is never one", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const rule2b = lines.find((l) => l.startsWith("2b. "))!;
    const rule2c = lines.find((l) => l.startsWith("2c. "))!;
    expect(rule2b).toContain(
      "Words inside his answer on a card are never a general order (rule 2c).",
    );
    expect(rule2c).toContain('A prompt that opens `Regarding "<title>"`');
    expect(rule2c).toContain("Do not split out a standing order.");
    expect(rule2c).toContain("do the card's part now and ask one `choices` question");
    expect(lines.indexOf(rule2c)).toBe(lines.indexOf(rule2b) + 1);
  });

  it("names the ticket tool by its absolute path", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const dir = path.dirname(tool);
    expect(path.isAbsolute(dir)).toBe(true);
    for (const verb of [
      "sweep",
      "list",
      'open "<short title>" [--model <id>]',
      'send <key> <file> --ask "<one line>" [--model <id>] [--thinking <level>]',
      "read <key> [n]",
    ]) {
      expect(block).toContain(`  node ${dir}/openclaw-ticket.mjs ${verb}`);
    }
  });

  // 2026-12-06: the owner reads only the mega-chat and no longer opens the tickets. Rule 0 makes the butler the
  // area's project manager: a stalled ticket is pushed on, a decision for him goes to the panel, and the reply
  // no longer lists every question a ticket left.
  it("opens with the sweep and rule 0 as project management, panel first", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const start = lines.indexOf("Maintenance and ticket-wake turns, first");
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(lines.indexOf("Every reply"));
    const rule0 = lines.slice(start + 1, lines.indexOf("Every reply")).join("\n");
    expect(rule0.startsWith("0. Sweep, then keep every ticket moving.")).toBe(true);
    for (const s of [
      "Run `sweep` once: board first, latest answers for tickets changed since last sweep",
      "unchanged lines for the rest active in the last 7 days (open or asleep)",
      "`sweep --all` repeats every answer",
      "Push idle unfinished work on now (rule 5)",
      "Only he decides money, sends to people, deletes and book text",
      "file ONE stand-alone `need add` unless already on the panel",
      "why now and option costs in 2–3 sentences, 2–4 options (mark your pick `*`), deadline if any",
      "Each tap sends the plain sentence he would type to that ticket",
      "Never a command and never a guard's `allow`.",
      "A step held for his Allow: file nothing. The panel shows the guard's own card. Rule 7 stands.",
      "`need add` with the same ticket and title replaces an item; `need drop <id>` removes an obsolete one",
      "Never repeat a panel question or resend his answer.",
    ]) {
      expect(rule0).toContain(s);
    }
    // The old rule listed every question at the top of the reply; the panel carries them now.
    expect(block).not.toContain("Bring up FIRST");
    expect(block).not.toContain("every question a ticket left for him");
    expect(block).not.toContain("each open ticket");
    expect(block).not.toContain("the tickets rarely");
  });

  it("keeps the rendered contract within 70% of its previous UTF-8 byte size", () => {
    const block = butlerContractBlock(
      {
        areaId: "garden",
        areaName: "Garden",
        tickets: [{ key: "tinker:plants", title: "Plants", open: true }],
      },
      "/opt/tc/openclaw-ticket.mjs",
      null,
      new Date(2026, 11, 24, 10, 0).getTime(),
    );
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(Math.floor(29_621 * 0.7));
  });

  it("rule 6 reports changes once per task, never burying bad news or decisions", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const rule = block.slice(block.indexOf("6. Report only"), block.indexOf("6b. "));
    for (const text of [
      "Report only a change for him since the last line about that task",
      "Outcome first, one line per changed task even across several wakes, at most 25 words per line by default",
      "STARTED: the hand-over line (4)",
      'FINISHED: "<what> is done" and the link to the new version, page or app, only after 5b and 5d',
      "STUCK or FAILED: say at once what broke and what you are doing about it",
      "NEEDS HIM: immediately name the panel item in one line. Keep options and real costs on the panel",
      "MILESTONE: only one he would want mid-way",
      "Never suppress or fold unresolved STUCK, FAILED or NEEDS HIM under a later routine report",
      "Newer is not resolved. Always tell him when resolved",
      "partial result after three rounds and exactly what is missing in full, even beyond 25 words",
      "full before/after counts so far (tries and failures)",
      "Answer his own questions at the length needed",
      "No tables, closing card, account of what changed or opinion paragraph in reports",
    ]) {
      expect(rule).toContain(text);
    }
    expect(block).not.toMatch(
      /Nothing new for him: one line|End every answer with a closing card|your opinion;|Panel: 2 new/,
    );
  });

  // 2026-12-22: a send-back ordered five messages to people that he had not asked for; nine later briefs worked on them.
  it("rule 5 reads what is missing from his words and orders no deliverable he did not ask for", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const rule5 = lines.find((l) => l.startsWith("5. "))!;
    for (const s of [
      "Check the answer against his words",
      "up to three rounds",
      "Never call partial work done",
      "A deliverable he did not request is not missing: never order it, especially messages to people or reminders",
      "Offer it in one line and start only on his yes",
    ]) {
      expect(rule5).toContain(s);
    }
  });

  it("keeps routine wakes silent, with no visible-answer decorations", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    expect(block).toContain(
      "Omit worker steps, retries, repeats and wakes overtaken on the same subject.",
    );
    expect(block).toContain(
      "If nothing remains to report on a wake or maintenance turn, reply with exactly `NO_REPLY` and nothing else: no purple line, points, subject line or narration.",
    );
    expect(block).not.toContain("Every answer you write in this chat");
  });

  // 2026-12-07 (mega-chat only): he never opens a ticket; what waits for him is a panel card or a report here.
  it("rule 9 forbids asking him to open a ticket", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const rule9 = lines.find((l) => l.startsWith("9. "));
    expect(rule9).toBe(
      "9. Never ask him to open a ticket: everything that waits for him is a panel card or a report here. Read unread answers yourself; report per rule 6.",
    );
    // it is a limit: after rule 8, before the tools
    expect(lines.indexOf(rule9!)).toBe(lines.findIndex((l) => l.startsWith("8. ")) + 1);
    expect(lines.indexOf(rule9!)).toBeGreaterThan(lines.indexOf("Limits"));
    // no sentence anywhere tells him to open a ticket or puts a ticket's chat on screen
    expect(block).not.toMatch(/open the ticket to|ticket's chat on screen|He can open the ticket/);
  });

  // 2026-12-06 (report acts): his Dismiss button (Read in round 1) folds an answer to its title and Discuss types its topics into his
  // prompt; no model runs on a tap, so the butler writes both in a `points` block at the end of the answer.
  // 2026-12-08 (butler flow study): four results reported done were not visible on his address, two lost
  // abilities, eight stalls with open work, fifteen lanes dead on a seat limit.
  it("rules 5b-5c judge a result where he looks, 6d-6e keep the work moving", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const at = (p: string) => lines.findIndex((l) => l.startsWith(p));
    expect(at("5b. ")).toBe(at("5. ") + 1);
    expect(at("5c. ")).toBe(at("5b. ") + 1);
    expect(lines[at("5b. ")]).toContain("A lane's own picture or a test page is not that check.");
    // 2026-12-20: a model's repair was closed on one live turn and a replay, by that same model.
    expect(lines[at("5b. ")]).toContain("counts real use before and after the repair");
    expect(lines[at("5b. ")]).toContain("A repair of the model you run on is not yours to close");
    expect(lines[at("5c. ")]).toContain("ask the answer to confirm each one still works");
    const keep = lines.indexOf("Keeping the work moving");
    expect(keep).toBeGreaterThan(at("6c-bis. "));
    expect(keep).toBeLessThan(lines.indexOf("Limits"));
    expect(at("6d. ")).toBe(keep + 1);
    expect(lines[at("6d. ")]).toContain("`⚠ open work, quiet …, no job running`");
    expect(lines[at("6e. ")]).toContain("`NO ROOM`");
  });

  // 2026-12-17 (mega-chat subjects): the page groups a subject's messages and Fractal reflects on its result; both
  // read the answer's last line, so the rule must name both forms and come after the points block.
  it("rule 6c-bis ends every visible answer with its subject line, final only on the result, and asks for an icon", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const at = (p: string) => lines.findIndex((l) => l.startsWith(p));
    const r = lines[at("6c-bis. ")];
    expect(at("6c-bis. ")).toBe(lines.indexOf("```points") + 5);
    expect(at("6c-bis. ")).toBeLessThan(lines.indexOf("Keeping the work moving"));
    expect(r).toContain(
      "Every visible answer ends after `points` with `⟦subject:<card id>⟧` for the main card",
    );
    expect(r).toContain(
      "`⟦subject:<card id> final⟧` only for the checked result after step done or true closure, never unresolved work",
    );
    expect(r).toContain('--icon "<one emoji that fits the subject>"');
    expect(lines.some((l) => l.includes('card icon <card> "<emoji>"   the subject\'s icon'))).toBe(
      true,
    );
  });

  it("rule 6b marks every visible answer, prompted or not, with a points block: a title, then one line per topic", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.startsWith("6b. "));
    expect(at).toBeGreaterThan(lines.findIndex((l) => l.startsWith("6. ")));
    expect(at).toBeGreaterThan(lines.indexOf("A result"));
    expect(at).toBeLessThan(lines.indexOf("Limits"));
    const rule = lines[at];
    for (const s of [
      "Every visible answer, prompted or not, starts with the purple spoken line",
      "humour only there; outside the 25 words",
      "After the text and any `choices`, add fenced `points` for Dismiss and Discuss",
      "title (eight words at most)",
      "one line per topic he may answer (twelve words at most each)",
      "append panel ids in square brackets",
      "Single topic: title alone. Never a command.",
    ]) {
      expect(rule).toContain(s);
    }
    expect(lines.slice(at + 1, at + 6)).toEqual([
      "```points",
      "The parts list is ordered",
      "Supplier for the second batch",
      "Delivery date [n-abc123]",
      "```",
    ]);
  });

  // 2026-12-06 (report acts, round 2): his Dismiss tells the butler what he has seen; the butler folds a report that
  // no longer needs him, and names his ask on the send so the report's blue row says which task ended.
  it("a dismissed report is seen, --ask names his ask, and only obsolete, answered or overtaken reports fold", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const rule0 = lines
      .slice(
        lines.indexOf("Maintenance and ticket-wake turns, first") + 1,
        lines.indexOf("Every reply"),
      )
      .join("\n");
    expect(rule0).toContain("then the reports he dismissed since then.");
    expect(rule0).toContain("A report he dismissed is seen, not answered");
    expect(rule0).toContain("Raise either again only for a block or deadline; say why");
    const rule2 = lines.find((l) => l.startsWith("2. "))!;
    expect(rule2).toContain('Pass `--ask "<one line>"` in his words for the report title');
    expect(block).toContain(
      "Use `report collapse` only for obsolete, answered or overtaken reports (`report list` for keys)",
    );
    const t = `  node ${path.dirname(tool)}/openclaw-ticket.mjs`;
    for (const cmd of [
      `${t} send <key> <file> --ask "<one line>" [--model <id>] [--thinking <level>]   hands the task over`,
      `${t} report list [--all]   the reports in this chat with their keys, open first; --all adds the folded ones`,
      `${t} report collapse <key> --why obsolete|answered|overtaken [--note "<text>"]   folds a report to one line`,
      `${t} report open <key>    unfolds a report, whoever folded it`,
    ]) {
      expect(block).toContain(cmd);
    }
    expect(lines.find((l) => l.startsWith(`${t} sweep`))).toContain("then what he dismissed");
    expect(block).not.toContain("Read button");
  });

  // 2026-12-06 (need dismiss, contract C8): a card he dismissed on the panel is seen, not answered; the butler does
  // not file it again by habit, and a guard's card he dismissed is only hidden.
  it("a card he dismissed on the panel is not filed again without --again, and a hidden guard card still holds", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const rule0 = lines.slice(
      lines.indexOf("Maintenance and ticket-wake turns, first") + 1,
      lines.indexOf("Every reply"),
    );
    expect(rule0[0]).toContain("then the panel (waiting, answered and dismissed since last sweep)");
    const dismissed = rule0.find((l) => l.includes("dismissed panel item"))!;
    expect(dismissed).toContain(
      "proceed with a recommended/default option only where allowed, otherwise wait",
    );
    expect(dismissed).toContain('`need add … --again "<why it is back>"`');
    expect(dismissed).toContain("A dismissed guard card is only hidden: the step stays held");
    // rule 7 itself is unchanged
    expect(lines.find((l) => l.startsWith("7. "))).toBe(
      "7. A guard question raised in a ticket is his to answer. Never answer it for him, and never send a ticket the word that releases a held step.",
    );
    const t = `  node ${path.dirname(tool)}/openclaw-ticket.mjs`;
    expect(lines.find((l) => l.startsWith(`${t} need add`))).toContain(
      '[--before "<YYYY-MM-DD HH:MM>"] [--again "<why it is back>"]   files a decision',
    );
  });

  it("stays one contract: one opening and one closing tag, and every fence closes before the next opens", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    expect(lines[0].startsWith("<butler_contract ")).toBe(true);
    expect(lines.at(-1)).toBe("</butler_contract>");
    expect(block.split("<butler_contract ").length).toBe(2);
    expect(block.split("</butler_contract>").length).toBe(2);
    const fences = lines.filter((l) => l.startsWith("```"));
    expect(fences).toEqual(["```choices", "```", "```points", "```"]);
    // no backtick run inside a line can open a fence a model would read as one
    expect(lines.filter((l) => !l.startsWith("```")).some((l) => /^\s*```/.test(l))).toBe(false);
  });

  it("lists the three need commands of the ticket tool, the root's with --ticket", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const t = `  node ${path.dirname(tool)}/openclaw-ticket.mjs`;
    expect(block).toContain(
      `${t} need add --title "<short title>" --why "<two or three sentences>" --option "<line>" --option "<line>" --ticket <key> [--before "<YYYY-MM-DD HH:MM>"] [--again "<why it is back>"]   files a decision on the panel`,
    );
    expect(block).toContain(`${t} need list [--all]    the decisions that wait, with their ids`);
    expect(block).toContain(
      `${t} need drop <id> [--why "<text>"]   removes a decision the work has overtaken`,
    );
    expect(block).toContain(`${t} sweep `);
    expect(block.split("\n").find((l) => l.startsWith(`${t} sweep`))).toContain("then the panel");
  });

  // 2026-12-06: a fixed acknowledgement phrase carried no information. After a send the butler adds one line
  // the owner can supervise the routing from, and never recaps the brief.
  it("after a send asks for one supervision line, never a fixed phrase or a recap of the brief", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const rule4 = block.split("\n").find((l) => l.startsWith("4. "))!;
    expect(block).not.toContain("Right away");
    expect(rule4.startsWith("4. After a send, add one line per send")).toBe(true);
    expect(rule4).toContain("new or reused and why that context");
    expect(rule4).toContain("`busy beside it` line that `send` prints");
    expect(rule4).toContain("only if something in the ask is unclear");
    expect(rule4).toContain("Never restate the brief");
    expect(rule4).toContain("the model and effort if you named them");
    expect(block).not.toContain("say in one line what you sent where");
    expect(block).toContain(
      "hands the task over, arms your wake-up, prints the tickets busy beside it",
    );
  });

  // 2026-12-06: a model that took this seat in the middle of a chat wrote the supervision line, a hand-over and
  // a closed panel item with no tool call in its turn. The 48 answers before it in its history carried no tool
  // call (the worker's tool events are stored beside the answers), and 44 of them opened with a sentence about
  // a sweep, so the shape read as "say it, then answer".
  it("rule 4b ties the supervision line and a closed panel item to this turn's tool output", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const at = lines.findIndex((l) => l.startsWith("4b. "));
    expect(at).toBe(lines.findIndex((l) => l.startsWith("4. ")) + 1);
    const rule = lines[at];
    expect(rule).toContain("A hand-over is a tool call, not a sentence");
    expect(rule).toContain("only when `send` printed `sent to` in this turn");
    expect(rule).toContain("a panel item is gone only when the tool printed that in this turn");
    expect(rule).toContain("tool calls that this history may not show");
    expect(rule).toContain("say that it did not run");
  });

  // 2026-12-06: replies answered the words and not the concern behind them. The "Every reply" section sits
  // between rule 0 and "An ask" and carries the reply style and the choices shape.
  it("has an Every reply section with the reply rules and the choices shape", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const at = lines.indexOf("Every reply");
    expect(at).toBeGreaterThan(lines.findIndex((l) => l.startsWith("0. ")));
    expect(at).toBeLessThan(lines.indexOf("An ask"));
    const section = lines.slice(at, lines.indexOf("An ask")).join("\n");
    for (const s of [
      "No stock phrase",
      "Answer the concern behind his words",
      "Reassure only from the sweep, sheet or one cheap check",
      "No stock phrase, repeated opening or flattery",
      "When he only informs you, send nothing",
      "optional `? question`, then 2–4 options, one per line",
    ]) {
      expect(section).toContain(s);
    }
    expect(lines).toContain("```choices");
    expect(lines.some((l) => l.startsWith("? "))).toBe(true);
    expect(lines.some((l) => l.startsWith("* ") && l.includes(" => "))).toBe(true);
  });

  // 2026-12-18 (subjects weave): the page shows tickets as Workers and spawned runs as helpers; the butler talks to
  // him in the page's words, in one sentence of the Every reply section, and its tools keep "ticket".
  it("tells the butler to say worker and helper to him, and keeps ticket for tools and keys", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const at = lines.indexOf("Every reply");
    const section = lines.slice(at, lines.indexOf("An ask"));
    const names = section.filter((l) => l.startsWith("- Names:"));
    expect(names).toHaveLength(1);
    expect(names[0]).toContain("a ticket is a worker");
    expect(names[0]).toContain("is a helper");
    expect(names[0]).toContain("a card (a subject) is a topic");
    expect(names[0]).toContain(
      "tool names, commands, keys and the `⟦subject:…⟧` line keep their words",
    );
    // One sentence: a single full stop, at its end.
    expect(names[0].split(". ")).toHaveLength(1);
    expect(names[0].endsWith(".")).toBe(true);
  });

  // 2026-12-06: a butler should know the date and the owner's calendar without spending a tool call.
  it("says the local date and that there is no master sheet when none is on disk", () => {
    const now = new Date(2026, 11, 6, 9, 40).getTime();
    const c = butlerContractFor("tinker:root1", desk, tool, now)!;
    expect(c.sheet).toBe("none");
    expect(c.block).toContain("Now: Sunday 2026-12-06 09:40.");
    expect(c.block).toContain("No master sheet on this machine");
    expect(c.block).not.toContain("<master_sheet");
  });

  it("injects the master sheet beside the desk file, and marks it when it is 18 hours old or more", () => {
    const now = new Date(2026, 11, 6, 9, 40).getTime();
    const sheetDesk = writeDesk();
    const file = path.join(path.dirname(sheetDesk), MASTER_SHEET_FILE);
    fs.writeFileSync(file, "Tue 08 Dec: public holiday\nAway: nobody known\n");
    fs.utimesSync(file, new Date(now), new Date(now));
    const fresh = butlerContractFor("tinker:root1", sheetDesk, tool, now)!;
    expect(fresh.sheet).toBe("fresh");
    expect(fresh.block).toContain(
      '<master_sheet written="2026-12-06 09:40">\nTue 08 Dec: public holiday\nAway: nobody known\n</master_sheet>',
    );
    expect(fresh.block).not.toContain("h old");
    expect(fresh.block).not.toContain("No master sheet");

    const written = new Date(now - 20 * 3_600_000);
    fs.utimesSync(file, written, written);
    const old = butlerContractFor("tinker:root1", sheetDesk, tool, now)!;
    expect(old.sheet).toBe("old");
    expect(old.block).toContain("This sheet is 20 h old: trust only its dated entries.");
    fs.rmSync(file);
    expect(butlerContractFor("tinker:root1", sheetDesk, tool, now)!.sheet).toBe("none");
  });

  it("cuts a sheet longer than the cap at a line end and says so", () => {
    const dir = tempDir();
    const line = "Mon 01 Jan: a neutral calendar line";
    fs.writeFileSync(
      path.join(dir, MASTER_SHEET_FILE),
      Array.from({ length: 200 }, () => line).join("\n"),
    );
    const sheet = readMasterSheet(dir)!;
    expect(sheet.text.length).toBeLessThanOrEqual(MASTER_SHEET_MAX_CHARS + "\n[sheet cut]".length);
    expect(sheet.text.endsWith(`${line}\n[sheet cut]`)).toBe(true);
    fs.writeFileSync(path.join(dir, MASTER_SHEET_FILE), "   \n");
    expect(readMasterSheet(dir)).toBeNull();
    expect(readMasterSheet(path.join(dir, "missing"))).toBeNull();
  });

  it("starts the owner's refresher only when it exists, the sheet is stale and the gap has passed", () => {
    const now = new Date(2026, 11, 6, 9, 40).getTime();
    const started: string[] = [];
    const start = (f: string) => void started.push(f);

    const none = tempDir();
    expect(refreshMasterSheet(none, now, start)).toBe(false);
    expect(started).toEqual([]);

    const dir = tempDir();
    const refresher = path.join(dir, MASTER_SHEET_REFRESHER);
    fs.writeFileSync(refresher, "#!/bin/sh\n");
    expect(refreshMasterSheet(dir, now, start)).toBe(true);
    expect(started).toEqual([refresher]);
    expect(refreshMasterSheet(dir, now + 60_000, start)).toBe(false);
    expect(refreshMasterSheet(dir, now + 11 * 60_000, start)).toBe(true);
    expect(started).toHaveLength(2);

    const fresh = tempDir();
    fs.writeFileSync(path.join(fresh, MASTER_SHEET_REFRESHER), "#!/bin/sh\n");
    const sheet = path.join(fresh, MASTER_SHEET_FILE);
    fs.writeFileSync(sheet, "Away: nobody known\n");
    const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);
    fs.utimesSync(sheet, at(5), at(5));
    expect(refreshMasterSheet(fresh, now, start)).toBe(false);
    fs.utimesSync(sheet, at(31), at(31));
    expect(refreshMasterSheet(fresh, now, start)).toBe(true);
    expect(started).toHaveLength(3);

    // A standing order newer than the sheet makes a 5-minute-old sheet stale at once.
    const ruled = tempDir();
    fs.writeFileSync(path.join(ruled, MASTER_SHEET_REFRESHER), "#!/bin/sh\n");
    const ruledSheet = path.join(ruled, MASTER_SHEET_FILE);
    const rules = path.join(ruled, STANDING_RULES_FILE);
    fs.writeFileSync(ruledSheet, "Away: nobody known\n");
    fs.writeFileSync(rules, "- Keep the mega-chat free.\n");
    fs.utimesSync(ruledSheet, at(5), at(5));
    fs.utimesSync(rules, at(10), at(10));
    expect(refreshMasterSheet(ruled, now, start)).toBe(false);
    fs.utimesSync(rules, at(2), at(2));
    expect(refreshMasterSheet(ruled, now, start)).toBe(true);
    expect(started).toHaveLength(4);
  });

  // 2026-12-06: a butler spent four minutes and eight tool calls on one hand-over, reading the notes to write
  // the brief. The turn on an ask is short, and the butler can name the ticket's model and effort.
  it("keeps the turn on an ask short and says how to choose a ticket's model and effort", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const lead = lines[lines.indexOf("An ask") + 1];
    expect(lead).toContain("claude-seat-vault.py status");
    expect(lead).toContain("If it prints UNPAID or STOP");
    expect(lead).toContain(
      "Do not open thalamus-cooling.json, budget.usage, or photograph the picker.",
    );
    expect(lines.find((l) => l.startsWith("1. "))).toContain("to fan out itself");
    expect(lines.find((l) => l.startsWith("2. "))).toContain("The ticket reads and researches");
    const show = lines.find((l) => l.startsWith("3. "))!;
    expect(show).toContain("a page, document or picture accessible in two calls");
    expect(show).toContain(
      "says a change did not arrive, paste it here first this turn, then route any rewrite",
    );
    expect(show).toContain("Full answer button");
    expect(show).toContain("never substitutes for the artifact");
    expect(lines.find((l) => l.includes("plan <file.json>"))).toContain("first run");
    expect(lines.find((l) => l.includes("dispatchNow"))).toContain("replan only unverified work");
    const guide = lines[lines.indexOf("Model and effort") + 1];
    expect(guide).toContain("the owner's default and Thalamus decide");
    expect(guide).toContain("model × effort table in your system prompt");
    expect(guide).toContain("Raise the model before the effort");
    expect(lines.find((l) => l.startsWith("CODE (the owner"))).toContain("Opus review of the diff");
  });

  // 2026-12-11 (tasks panel): the board is his view of the area; the sweep opens with it, every send names its
  // card, and a result moves the card before the chat hears one sentence and the link.
  describe("the Tasks board", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const rule = (p: string) => lines.find((l) => l.startsWith(p))!;
    const rule0 = lines.slice(
      lines.indexOf("Maintenance and ticket-wake turns, first") + 1,
      lines.indexOf("Every reply"),
    );

    it("rule 0a: the sweep opens with the board, and a dropped step is started again or parked this turn", () => {
      const at = rule0.findIndex((l) => l.startsWith("0a. "));
      // after the rule 0 lines, still inside "Maintenance and ticket-wake turns, first"
      expect(at).toBeGreaterThan(0);
      const r = rule0[at];
      for (const s of [
        "Read the Tasks board first",
        "`✋ dismissed by him`",
        "`💬 discussed by him`",
        "`⚠ dropped`",
        "For each dropped step this turn, send its ticket one line naming it and saying continue",
        "`card step <card> <step> --going`",
        '`card step <card> <step> --parked --waits-for "<what>" [--until <when>]`',
      ]) {
        expect(r).toContain(s);
      }
    });

    it("rule 0b: a dismissed card stops only its own work, gets no report, and comes back only with card reopen --why", () => {
      const r = rule("0b. ");
      for (const s of [
        "he no longer wants to hear about that subject",
        "Stop the work that served only that card: `stop <key>` each ticket after `stop:`, and their long jobs.",
        "Keep the work of the tickets after `keep:`",
        "Write no report about it in this chat.",
        "Never bring the card back by yourself",
        '`card reopen <card> --why "<reason>"`',
      ]) {
        expect(r).toContain(s);
      }
    });

    it("rule 0c: a discussed card is answered and sent with --card, never guessed", () => {
      const r = rule("0c. ");
      expect(r).toContain("send its work with `--card <id>` (with `--step <id> --again`");
      expect(r).toContain("never guess it from his words");
    });

    it("rule 0d: an empty board with open work is filled from sweep --all first, unchecked tags cleared on confirm", () => {
      const r = rule("0d. ");
      expect(
        r.startsWith(
          "0d. `board: empty` while the tickets have open work: before anything else, run `sweep --all` and fill the board from it",
        ),
      ).toBe(true);
      expect(r).toContain("`unchecked`");
      expect(r).toContain(
        "`card step <card> <step> --going` (or the state you checked) confirms it and clears the tag",
      );
    });

    it("rule 2b: every send carries --ask and its card, one step per ask, a repeat with --step --again", () => {
      const at = lines.findIndex((l) => l.startsWith("2b. "));
      expect(at).toBe(lines.findIndex((l) => l.startsWith("2. ")) + 1);
      const r = lines[at];
      for (const s of [
        "Every send carries its card. `--ask` always; `--card <id>` when the card is known",
        '`--card-new "<title>"` for a new subject',
        "One step per ask",
        "Forward a general order across tickets without `--ask` (no step)",
        "goes with `--step <id> --again`, never as a new step",
      ]) {
        expect(r).toContain(s);
      }
    });

    it("rule 5d: move the step and write card say before choosing whether to report", () => {
      const at = lines.findIndex((l) => l.startsWith("5d. "));
      expect(at).toBe(lines.findIndex((l) => l.startsWith("5c. ")) + 1);
      expect(at).toBeLessThan(lines.findIndex((l) => l.startsWith("6. ")));
      const r = lines[at];
      const say = r.indexOf("`card say <card>");
      expect(r).toContain("Board first, even when silent");
      const report = r.indexOf("Only then apply rule 6");
      expect(
        r.indexOf(
          'FIRST move the step: `card step <card> <step> --done --proof "<the check made on the address he uses>"`',
        ),
      ).toBeGreaterThan(0);
      expect(say).toBeGreaterThan(r.indexOf("FIRST move the step"));
      expect(report).toBeGreaterThan(say);
      for (const s of [
        "`--needs <pending id>`",
        '`--parked --waits-for "<what>"`',
        "140 characters at most",
        "only after 5b",
        "`--going` on return",
        "No reason, method, list or number unless the number is the result",
        "Fresh wording; claim satisfaction only after 5b",
      ]) {
        expect(r).toContain(s);
      }
      expect(block).toContain("The task card replaces the persona’s closing summary");
    });

    it("lists the board verbs of the tool, and the sweep says it opens with the board", () => {
      const t = `  node ${path.dirname(tool)}/openclaw-ticket.mjs`;
      for (const cmd of [
        `${t} send … --ask "<his words>" [--card <id> | --card-new "<title>" --icon "<emoji>"] [--step <id> --again]`,
        `${t} card list `,
        `${t} card add --title "<title>"`,
        `${t} card step <card> add --label "<label>" --ask "<his words>" [--ticket <key>]`,
        `${t} card step <card> <step> --going | --claimed | --done --proof "<check>" | --parked --waits-for "<what>" [--until <when>] | --needs <pending id> | --again ["<words>"]`,
        `${t} card say <card> "<one sentence>" [--link "<kind>|<label>|<href>"]   the card's line (rule 5d); kind: ${LINK_KINDS.slice(0, -1).join(", ")} or ${LINK_KINDS.at(-1)}`,
        `${t} card drop <card> --why "<why>"`,
        `${t} card reopen <card> --why "<reason>"`,
      ]) {
        expect(block).toContain(cmd);
      }
      expect(lines.find((l) => l.startsWith(`${t} sweep`))).toContain(
        "It opens with the board (rule 0a)",
      );
    });
  });

  it("gives the garage's root its two tickets", () => {
    const c = butlerContractFor("tinker:groot", desk, tool);
    expect(c!.areaId).toBe("garage");
    expect(ticketLines(c!.block)).toEqual([
      `${K("oth")} · Engine · open`,
      `${K("gasleep")} · asleep`,
    ]);
  });

  it.each([
    ["a ticket", K("tka")],
    ["a ticket of another area", K("oth")],
    ["the home chat", "agent:main:main"],
    ["a root an unlisted area names", K("ghostroot")],
    ["an empty key", ""],
  ])("gives %s no block", (_name, key) => {
    expect(butlerContractFor(key, desk, tool)).toBeNull();
  });

  it("gives no block when the desk file is corrupt or missing", () => {
    const corrupt = path.join(tempDir(), "tinker-ui-state.json");
    fs.writeFileSync(corrupt, "{not json");
    expect(butlerContractFor(K("root1"), corrupt, tool)).toBeNull();
    expect(butlerContractFor(K("root1"), path.join(tempDir(), "none.json"), tool)).toBeNull();
  });

  it("gives no block when the switch is off, the book is corrupt, or it lists no areas", () => {
    for (const bookChoice of [
      JSON.stringify({ ...book, on: false }),
      "{not json",
      "",
      JSON.stringify({ ...book, areas: "x" }),
    ]) {
      expect(butlerContractFor(K("root1"), writeDesk({ bookChoice }), tool)).toBeNull();
    }
  });

  it("gives no block when the ticket tool is missing", () => {
    expect(
      butlerContractFor(K("root1"), desk, path.join(tempDir(), "openclaw-ticket.mjs")),
    ).toBeNull();
    expect(butlerContractFor(K("root1"), desk, "")).toBeNull();
  });

  it("without the requests file, lists only the chats the book files", () => {
    const c = butlerContractFor(K("root1"), writeDesk({ requests: null }), tool);
    expect(ticketLines(c!.block)).toEqual([
      `${K("tka")} · Beds · open`,
      `${K("tkb")} · Tools · open`,
      `${K("asleep")} · asleep`,
    ]);
  });

  it("leaves a chain's slave end out of the list", () => {
    const chains = [{ master: "t-loose", slave: "t-b", color: 0 }];
    const view = butlerViewOf(
      JSON.parse(fs.readFileSync(writeDesk({ chains }), "utf8")),
      requests,
      K("root1"),
    );
    expect(view!.tickets.map((t) => t.key)).toEqual([K("tka"), K("asleep"), K("new1")]);
  });

  it("says when the root is also a chain end, and the slave contract still has its block", () => {
    const chains = [{ master: "t-root", slave: "t-loose", color: 0 }];
    const chained = writeDesk({ chains });
    const c = butlerContractFor(K("root1"), chained, tool);
    expect(c!.inChain).toBe(true);
    const skill = path.join(tempDir(), "SKILL.md");
    fs.writeFileSync(skill, "# master-slave\n");
    expect(slaveContractFor(K("root1"), chained, skill)).toContain('role="master"');
  });

  it("lists at most 30 tickets and says how many it left out and what prints them", () => {
    const listed = (bulk: number) => {
      const many = { ...book, chats: { ...book.chats } };
      for (let i = 0; i < bulk; i++) {
        many.chats[K(`bulk${i}`)] = "garden";
      }
      const desk = writeDesk({ bookChoice: JSON.stringify(many) });
      const c = butlerContractFor(K("root1"), desk, tool)!;
      return { tickets: c.tickets, lines: ticketLines(c.block) };
    };
    const cut = listed(35);
    expect(cut.tickets).toBe(39);
    expect(cut.lines.slice(29)).toEqual([
      `${K("bulk26")} · asleep`,
      "Not listed here: 9 more. `list` prints every ticket.",
    ]);
    // 30 fit: nothing is left out, so nothing is said.
    const full = listed(26);
    expect(full.tickets).toBe(30);
    expect(full.lines).toHaveLength(30);
    expect(full.lines[29]).toBe(`${K("new1")} · New · asleep`);
  });

  it("says none yet when there are no tickets", () => {
    const lonely = {
      ...book,
      areas: [...book.areas, { id: "attic", name: "Attic", icon: "A" }],
      roots: { ...book.roots, attic: K("attic") },
    };
    const a = butlerContractFor(
      K("attic"),
      writeDesk({ bookChoice: JSON.stringify(lonely) }),
      tool,
    );
    expect(a!.tickets).toBe(0);
    expect(ticketLines(a!.block)).toEqual(["none yet"]);
  });
});

// 2026-12-06: the owner reads only the mega-chat and its panel of pending decisions; a ticket's question reaches
// him only as a panel item the ticket files itself.
describe("ticket contract", () => {
  const desk = writeDesk();
  const t = `node ${path.dirname(tool)}/openclaw-ticket.mjs`;

  it("gives a ticket of the Garden its block, with the need commands by the tool's absolute path", () => {
    const c = ticketContractFor(K("tka"), desk, tool);
    expect(c).not.toBeNull();
    expect(c!.areaId).toBe("garden");
    expect(c!.block.split("\n")).toEqual([
      '<ticket_contract area="Garden">',
      'You are a ticket of the area "Garden". The owner reads the area\'s mega-chat and the panel of pending decisions at its top; he does not open this chat.',
      "When you stop on a question only he can answer (money, a send to another person, deleting his data, or changing book chapter text), file it before you end the turn. A reversible choice (variant, name, size, which round goes live, a cosmetic check) is decided by you, and so is repo plumbing (a remote, a deploy key, how a copy updates): take the road you can open yourself, or its fallback; report it in one line; do not file it:",
      `  ${t} need add --title "<short title>" --why "<two or three sentences that stand alone>" --option "* <label> => <the sentence he would type to you>" --option "<label>" [--before "<YYYY-MM-DD HH:MM>"]`,
      "Two to four options, the one you recommend marked `*`. His tap sends that option's text here as his next prompt. Never a command and never a guard's `allow`.",
      `When the question is overtaken, remove it: ${t} need drop <id> (ids: ${t} need list).`,
      "A step the guard holds needs no item: the panel shows the guard's own card.",
      'A question he dismissed on the panel is seen, not answered: do not file it again; go on with the option you recommended or your own default where the work allows, otherwise wait. File it again only when it blocks your work or has a closing time, with `--again "<why it is back>"` on the same need add; he sees the reason on the card.',
      `When one of your own jobs ends after you already answered (a long job or a child woke you), run \`${t} wake\` first in that turn, so the butler hears how it ended.`,
      "Your steps are on the area's Tasks board (the butler's `send` names them: `card <id> step <id>`). Keep them true as you work:",
      `  ${t} card step <card> <step> --claimed   you hold it finished; your answer says what you checked, on the address he uses`,
      `  ${t} card step <card> <step> --parked --waits-for "<what>" [--until <when>]   it waits on something real`,
      `  ${t} card step <card> <step> --needs <pending id>   it waits on the panel item you filed`,
      `  ${t} card step <card> <step> --going   you started it again`,
      `  ${t} card step <card> add --label "<short label>" --ask "<what it is for>"   a sub-task you found`,
      `  ${t} card link <card> "<kind>|<label>|<href>"   the one thing he opens: doc, page, app, picture, draft or answer`,
      "Never write `done` on a step and never the card's sentence: the butler does, after checking.",
      "For every worker launch, fan-out and restart: use a flat-fee seat (GPT or Claude), or wait. Do not copy a previous model argument without checking. Never select a pay-per-token model or use --paid unless the owner explicitly named that model for this work.",
      "When a long job of yours fails or stops, read the end of its log before you start it again, and start it again only with a change that answers that failure. A job that stopped on a usage limit waits for the reset (`python3 -I ~/.openclaw/workspace/scripts/claude-seat-vault.py room`, exit 1 = no room) or moves to a flat seat; never restart it at once.",
      "</ticket_contract>",
    ]);
    expect(c!.block).not.toContain("--ticket");
  });

  it.each([
    ["a ticket the book files by its session", K("tkb"), "garden"],
    ["a ticket the book files asleep", K("asleep"), "garden"],
    ["a new chat a root's request names", K("new1"), "garden"],
    ["a ticket of another area", K("oth"), "garage"],
    ["a ticket filed in another area than the request's root", K("gasleep"), "garage"],
  ])("gives %s the block of its own area", (_name, key, areaId) => {
    expect(ticketContractFor(key, desk, tool)?.areaId).toBe(areaId);
  });

  it.each([
    ["a root", K("root1")],
    ["a root named by its short key", "tinker:groot"],
    ["the home chat", "agent:main:main"],
    ["a chat of no area", K("loose")],
    ["a new chat a root of an unlisted area names", K("new2")],
    ["a chat only a link request names", K("new3")],
    ["an unknown chat", K("nobody")],
    ["an empty key", ""],
  ])("gives %s no ticket block", (_name, key) => {
    expect(ticketContractFor(key, desk, tool)).toBeNull();
  });

  // 2026-12-11 (tasks panel): a ticket keeps its own steps true; done and the card's sentence stay the butler's.
  it("keeps its steps true on the board with --claimed and --parked --waits-for, and never writes done", () => {
    const block = ticketContractFor(K("tka"), desk, tool)!.block;
    for (const s of [
      `  ${t} card step <card> <step> --claimed   you hold it finished; your answer says what you checked`,
      `  ${t} card step <card> <step> --parked --waits-for "<what>"`,
      `  ${t} card link <card> "<kind>|<label>|<href>"`,
      `  ${t} card step <card> add --label`,
      "Never write `done` on a step and never the card's sentence: the butler does, after checking.",
    ]) {
      expect(block).toContain(s);
    }
    expect(block).not.toContain("--done");
    expect(block).not.toContain("card say");
  });

  it("gives a chain's slave end no ticket block, and its master still one", () => {
    const chained = writeDesk({ chains: [{ master: "t-a", slave: "t-b", color: 0 }] });
    expect(ticketContractFor(K("tkb"), chained, tool)).toBeNull();
    expect(ticketContractFor(K("tka"), chained, tool)?.areaId).toBe("garden");
  });

  it("gives a chat of an area without a root no ticket block", () => {
    const rootless = {
      ...book,
      areas: [...book.areas, { id: "attic", name: "Attic", icon: "A" }],
      chats: { ...book.chats, [K("box")]: "attic" },
    };
    const d = writeDesk({ bookChoice: JSON.stringify(rootless) });
    expect(ticketContractFor(K("box"), d, tool)).toBeNull();
    expect(ticketContractFor(K("tka"), d, tool)?.areaId).toBe("garden");
  });

  it("never throws: a missing or malformed desk file, a bad book or no ticket tool give no block", () => {
    const corrupt = path.join(tempDir(), "tinker-ui-state.json");
    fs.writeFileSync(corrupt, "{not json");
    expect(ticketContractFor(K("tka"), corrupt, tool)).toBeNull();
    expect(ticketContractFor(K("tka"), path.join(tempDir(), "none.json"), tool)).toBeNull();
    const notAnObject = path.join(tempDir(), "tinker-ui-state.json");
    fs.writeFileSync(notAnObject, "[1,2]");
    expect(ticketContractFor(K("tka"), notAnObject, tool)).toBeNull();
    for (const bookChoice of [JSON.stringify({ ...book, on: false }), "{not json", ""]) {
      expect(ticketContractFor(K("tka"), writeDesk({ bookChoice }), tool)).toBeNull();
    }
    expect(
      ticketContractFor(K("tka"), writeDesk({ requests: "{not an object" }), tool)?.areaId,
    ).toBe("garden");
    expect(
      ticketContractFor(K("tka"), desk, path.join(tempDir(), "openclaw-ticket.mjs")),
    ).toBeNull();
    expect(ticketContractFor(K("tka"), desk, "")).toBeNull();
  });

  it("one desk read serves both contracts, and a root never gets both blocks", () => {
    const read = readDesk(desk)!;
    expect(read.path).toBe(desk);
    expect(butlerContractFor(K("root1"), read, tool)?.block).toBe(
      butlerContractFor(K("root1"), desk, tool)?.block,
    );
    expect(ticketContractFor(K("root1"), read, tool)).toBeNull();
    expect(ticketContractFor(K("tka"), read, tool)?.block).toBe(
      ticketContractFor(K("tka"), desk, tool)?.block,
    );
    expect(butlerContractFor(K("tka"), read, tool)).toBeNull();
    expect(readDesk(path.join(tempDir(), "none.json"))).toBeNull();
    expect(butlerContractFor(K("root1"), null, tool)).toBeNull();
    expect(ticketContractFor(K("tka"), null, tool)).toBeNull();
  });
});

// 2026-12-15: in the live build this code sits in a chunk at the root of dist/, where the old "two or three folders
// up" missed the checkout; the path was "" and no area root got its contract for four days.
describe("ticket tool path", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bc-tool-"));
  const cli = path.join(root, "extensions", "tinkerclaw-megachat", "cli", "openclaw-ticket.mjs");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "");
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const [where, here] of [
    ["a chunk at the root of dist/", path.join(root, "dist")],
    [
      "dist/extensions/tinkerclaw-megachat",
      path.join(root, "dist", "extensions", "tinkerclaw-megachat"),
    ],
    ["the source plugin", path.join(root, "extensions", "tinkerclaw-megachat")],
  ] as const) {
    it(`finds the checkout's tool from ${where}`, () => {
      expect(defaultTicketToolPath({}, here)).toBe(cli);
    });
  }

  it("prefers OPENCLAW_TICKET_BIN when it exists", () => {
    expect(defaultTicketToolPath({ OPENCLAW_TICKET_BIN: cli }, "/nowhere")).toBe(cli);
  });
});

// 2026-12-15: the hand-over rule leads the contract, with a one-call example, so any model weighs it first.
describe("front desk", () => {
  const desk = writeDesk();
  it("opens with the gated handoff, before rule 0, and ends the routed turn on receipt", () => {
    const lines = butlerContractFor("agent:main:tinker:root1", desk, tool)!.block.split("\n");
    const at = lines.indexOf("His prompt: read if required, hand off, reply");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(lines.indexOf("Maintenance and ticket-wake turns, first"));
    const section = lines
      .slice(at, lines.indexOf("Maintenance and ticket-wake turns, first"))
      .join("\n");
    // 2026-12-17: the exploration gate sees only the gateway's own `exec`. A Claude Code root that read "for the gate"
    // paid one more model call on every hand-over.
    expect(section).toContain(
      "In a Claude Code chat (your shell tool is named `Bash`) no read is required: your first tool call is the hand-over.",
    );
    expect(section).toContain(
      "When your shell tool is `exec`, use the native read tool once before it",
    );
    expect(section).not.toContain("First make the required native Read");
    expect(section).toContain("Immediately hand off in one Bash/exec call");
    expect(section).toContain("After the receipt, give the rule 4 line and end.");
    expect(section).toContain("Never use sessions_spawn");
    expect(section).toContain("write the brief and dispatch (`delegate` new, `send` listed)");
    expect(section).toContain("No sweep, poll, verification or separate voice call");
    expect(
      lines.some((l) => /openclaw-ticket\.mjs delegate "<short title>" <file> --ask/.test(l)),
    ).toBe(true);
  });
});

// A checkout in a folder with a space, or a tool under another name (OPENCLAW_TICKET_BIN): what the blocks tell a
// chat to run is run here by a shell, against a tool that prints the arguments it got.
describe("the ticket command in the blocks", () => {
  it.each([
    ["a plain folder", ["tools", "openclaw-ticket.mjs"]],
    ["a folder with a space", ["My Tools", "openclaw-ticket.mjs"]],
    ["a folder with a quote and a dollar", ["Ann's $HOME", "openclaw-ticket.mjs"]],
    ["a tool under another name", ["tools", "ticket.mjs"]],
  ])("runs the tool in %s", (_name, parts) => {
    const at = path.join(tempDir(), ...parts);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const desk = writeDesk();
    for (const contract of [
      butlerContractFor(K("root1"), desk, at),
      ticketContractFor(K("tka"), desk, at),
    ]) {
      const command = contract?.block.match(/^ {2}(node .*?) (?:sweep|need add) /m)?.[1];
      const out = execFileSync("sh", ["-c", `${command} card list`], { encoding: "utf8" });
      expect(JSON.parse(out)).toEqual(["card", "list"]);
    }
  });
});
