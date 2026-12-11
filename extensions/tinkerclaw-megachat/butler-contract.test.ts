import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { slaveContractFor } from "../tinkerclaw-prefrontal/slave-contract.js";
import {
  butlerContractFor,
  butlerViewOf,
  MASTER_SHEET_FILE,
  MASTER_SHEET_MAX_CHARS,
  MASTER_SHEET_REFRESHER,
  readDesk,
  readMasterSheet,
  refreshMasterSheet,
  ticketContractFor,
} from "./butler-contract.js";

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
    const start = lines.indexOf("Every turn, first");
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(lines.indexOf("Every reply"));
    const rule0 = lines.slice(start + 1, lines.indexOf("Every reply")).join("\n");
    expect(rule0.startsWith("0. Sweep, then keep every ticket moving.")).toBe(true);
    for (const s of [
      "One `sweep` call prints the last answer of each ticket that moved since your previous sweep and one line, marked unchanged, for each other ticket active in the last 7 days, open or asleep (you read those answers then; `sweep --all` prints every answer again, for when you no longer hold them), then the panel",
      "You are this area's project manager; a ticket that slows down or stops is yours to start again.",
      "For each ticket that is idle but not done, decide which case it is:",
      "   - It stopped unfinished and asked him nothing: push it on yourself, now.",
      "   - It needs him, a question only he can answer or a choice that is his: unless the panel already holds it, file ONE panel item for it with `need add`.",
      "he will not open the ticket: the item must stand alone.",
      "Each option's text is the plain sentence he would type to that ticket",
      "Never a command and never a guard's `allow`.",
      "   - A step held for his Allow: file nothing. The panel shows the guard's own card. Rule 7 stands.",
      "   Keep the panel true. `need add` with the same ticket and title replaces an item; `need drop <id>` removes one",
      "Never ask him again what the panel already asked.",
      '   In your reply, do not list what waits: the panel carries it. One line is enough, for example "Panel: 2 new, 5 waiting".',
    ]) {
      expect(rule0).toContain(s);
    }
    // The old rule listed every question at the top of the reply; the panel carries them now.
    expect(block).not.toContain("Bring up FIRST");
    expect(block).not.toContain("every question a ticket left for him");
    expect(block).not.toContain("each open ticket");
    expect(block).not.toContain("the tickets rarely");
  });

  it("rule 6 names a decision for him in one line and leaves its options to the panel", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const rule6 = lines.find((l) => l.startsWith("6. "))!;
    expect(rule6).toContain(
      "what he needs to know, and in one line the decision it needs, if any (rule 0 puts it on the panel; do not repeat its options)",
    );
    expect(rule6).not.toContain("He can open the ticket");
  });

  // 2026-12-06 (report open): the answer to a result has no fixed length; it holds only what is news to him, and the
  // Full answer button under it shows the whole answer over the mega-chat, so the butler does not repeat what is there.
  // 2026-12-08: a show-it-to-me page still belongs in this reply; Full answer is extra, not a substitute.
  it("rule 6 sizes the answer to a result by what is news to him and points to the Full answer button", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const rule6 = lines.find((l) => l.startsWith("6. "))!;
    for (const s of [
      "The ticket keeps the rest. The length of your answer to a result is not fixed: size it by what it tells him.",
      "Keep a sentence only if it gives him something he does not already hold and that could change what he decides or does; judge what he already holds from what you know of him: what he said, what he has seen in this chat, the sheet.",
      "Nothing new for him: one line. A decision with real costs: as long as it needs, and no longer.",
      "A heading, a table, a list copied from the ticket or a closing summary card that repeats the text tells him nothing: leave it out.",
      "He opens the whole answer with the Full answer button under yours, which shows it over the mega-chat; what is there need not be said here.",
      "when he asked to be shown a page, a document or a picture, that artifact belongs in this reply; the Full answer button is extra, not a substitute.",
      "The same when he says a change did not arrive: paste the current artifact here first.",
    ]) {
      expect(rule6).toContain(s);
    }
    // 2026-12-07 (mega-chat only): a ticket's chat is never put on his screen
    expect(rule6).not.toContain("ticket's chat on screen");
    expect(rule6.endsWith("paste the current artifact here first.")).toBe(true);
    // no cap on its length, in lines or in words
    expect(rule6).not.toMatch(/lines of text at most|words at most/);
    // still one line: 6b follows it directly
    expect(lines.findIndex((l) => l.startsWith("6b. "))).toBe(lines.indexOf(rule6) + 1);
  });

  // 2026-12-07 (mega-chat only): he never opens a ticket; what waits for him is a panel card or a report here.
  it("rule 9 forbids asking him to open a ticket", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const rule9 = lines.find((l) => l.startsWith("9. "));
    expect(rule9).toBe(
      "9. Never ask him to open a ticket: everything that waits for him is a panel card or a report here. An unread answer of a ticket is yours to read and report, not his.",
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
    expect(lines[at("5c. ")]).toContain("ask the answer to confirm each one still works");
    const keep = lines.indexOf("Keeping the work moving");
    expect(keep).toBeGreaterThan(at("6c. "));
    expect(keep).toBeLessThan(lines.indexOf("Limits"));
    expect(at("6d. ")).toBe(keep + 1);
    expect(lines[at("6d. ")]).toContain("`⚠ open work, quiet …, no job running`");
    expect(lines[at("6e. ")]).toContain("`NO ROOM`");
  });

  it("rule 6b ends an unprompted answer with a points block: a title, then one line per topic", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.startsWith("6b. "));
    expect(at).toBe(lines.findIndex((l) => l.startsWith("6. ")) + 1);
    expect(at).toBeGreaterThan(lines.indexOf("A result"));
    expect(at).toBeLessThan(lines.indexOf("Limits"));
    const rule = lines[at];
    for (const s of [
      "An answer you write without his prompt (a ticket's result, a wake) ends with a fenced block whose language is `points`.",
      "First line: a title for the answer, eight words at most; he sees it when he folds the answer.",
      "Then one line per topic he may want to answer, twelve words at most each, worded so that his decision can follow it.",
      "A topic that is an item on the panel ends with that item's id in square brackets.",
      "With a single topic, write the title line alone.",
      "his Dismiss button folds the answer to its title, and his Discuss button types the title and the topics into his prompt, for him to fill in.",
      "Never a command in a line.",
      "A `choices` block may stand in the same answer; the `points` block goes after it, last.",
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
  it("a dismissed report is seen, --ask names his ask, and 6c folds a report with its command", () => {
    const block = butlerContractFor("tinker:root1", desk, tool)!.block;
    const lines = block.split("\n");
    const rule0 = lines
      .slice(lines.indexOf("Every turn, first") + 1, lines.indexOf("Every reply"))
      .join("\n");
    expect(rule0).toContain("then the reports he dismissed since then.");
    expect(rule0).toContain(
      "   A report he dismissed is seen, not answered. Do not raise its matter again, except when it blocks work or has a closing time; then say why it is back.",
    );
    const rule2 = lines.find((l) => l.startsWith("2. "))!;
    expect(rule2).toContain(
      'When you hand work to a ticket, pass `--ask "<one line>"` to `send`: what he asked for, in his own words. It becomes the title of the report when the ticket ends.',
    );
    const at = lines.findIndex((l) => l.startsWith("6c. "));
    expect(at).toBe(lines.indexOf("```points") + 5);
    expect(at).toBeLessThan(lines.indexOf("Limits"));
    expect(lines[at]).toBe(
      "6c. Fold a report in this chat that is obsolete, already answered or overtaken: `report collapse <key> --why obsolete|answered|overtaken` (keys: `report list`). He opens it with a tap.",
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
    const rule0 = lines.slice(lines.indexOf("Every turn, first") + 1, lines.indexOf("Every reply"));
    expect(rule0[0]).toContain(
      "then the panel: the decisions that wait for him, the ones he answered since your last sweep and the cards he dismissed there; then the reports he dismissed since then.",
    );
    const report = rule0.findIndex((l) => l.startsWith("   A report he dismissed is seen"));
    expect(rule0[report + 1]).toBe(
      '   A card he dismissed on the panel is seen, not answered. Do not file it again. Where the work allows, the ticket goes on with the option it recommended or its own default; otherwise it waits. File it again only when it blocks work or has a closing time, with `need add … --again "<why it is back>"`; he sees the reason on the card. A guard\'s card he dismissed is only hidden: the step is still held, and rule 7 does not change.',
    );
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
      "Reassurance is a claim",
      "No flattery",
      "When he only informs you, send nothing",
      "A complaint that a change did not arrive wants the artifact pasted in this chat, not another send.",
    ]) {
      expect(section).toContain(s);
    }
    expect(lines).toContain("```choices");
    expect(lines.some((l) => l.startsWith("? "))).toBe(true);
    expect(lines.some((l) => l.startsWith("* ") && l.includes(" => "))).toBe(true);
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
  });

  // 2026-12-06: a butler spent four minutes and eight tool calls on one hand-over, reading the notes to write
  // the brief. The turn on an ask is short, and the butler can name the ticket's model and effort.
  it("keeps the turn on an ask short and says how to choose a ticket's model and effort", () => {
    const lines = butlerContractFor("tinker:root1", desk, tool)!.block.split("\n");
    const lead = lines[lines.indexOf("An ask") + 1];
    expect(lead).toContain("Keep this turn short");
    expect(lead).toContain("about two tool calls");
    expect(lead).toContain("The ticket does the reading and the research, not you.");
    expect(lead).toContain("he asked to be shown a page, a document or a picture");
    expect(lead).toContain("paste it in this chat in this turn, then send any rewrite");
    expect(lead).toContain("Do not hand the showing to a ticket.");
    expect(lead).toContain("claude-seat-vault.py status");
    expect(lead).toContain("If it prints UNPAID or STOP");
    expect(lead).toContain(
      "Do not open thalamus-cooling.json, budget.usage, or photograph the picker.",
    );
    expect(lines.find((l) => l.startsWith("1. "))).toContain("to fan out itself");
    expect(lines.find((l) => l.startsWith("2. "))).toContain("Never read the notes through");
    expect(lines.find((l) => l.startsWith("3. "))).toContain(
      "A page, a document or a picture he asked to be shown",
    );
    expect(lines.find((l) => l.startsWith("5. "))).toContain(
      "If he says a change did not arrive, this chat still does not hold the artifact: paste it here.",
    );
    const guide = lines[lines.indexOf("Model and effort") + 1];
    expect(guide).toContain("the owner's default and Thalamus decide");
    expect(guide).toContain("model × effort table in your system prompt");
    expect(guide).toContain("Raise the model before the effort");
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

  it("lists at most 30 tickets and says none yet when there are none", () => {
    const many = { ...book, chats: { ...book.chats } };
    for (let i = 0; i < 35; i++) {
      many.chats[K(`bulk${i}`)] = "garden";
    }
    const c = butlerContractFor(K("root1"), writeDesk({ bookChoice: JSON.stringify(many) }), tool);
    expect(c!.tickets).toBe(39);
    expect(ticketLines(c!.block)).toHaveLength(30);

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
      "When you stop on a question only he can answer, or a choice that is his, file it before you end the turn:",
      `  ${t} need add --title "<short title>" --why "<two or three sentences that stand alone>" --option "* <label> => <the sentence he would type to you>" --option "<label>" [--before "<YYYY-MM-DD HH:MM>"]`,
      "Two to four options, the one you recommend marked `*`. His tap sends that option's text here as his next prompt. Never a command and never a guard's `allow`.",
      `When the question is overtaken, remove it: ${t} need drop <id> (ids: ${t} need list).`,
      "A step the guard holds needs no item: the panel shows the guard's own card.",
      'A question he dismissed on the panel is seen, not answered: do not file it again; go on with the option you recommended or your own default where the work allows, otherwise wait. File it again only when it blocks your work or has a closing time, with `--again "<why it is back>"` on the same need add; he sees the reason on the card.',
      `When one of your own jobs ends after you already answered (a long job or a child woke you), run \`${t} wake\` first in that turn, so the butler hears how it ended.`,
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
