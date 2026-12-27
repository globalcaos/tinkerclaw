import { beforeEach, describe, it, expect } from "vitest";
import {
  __resetExplorationGateForTest,
  createExplorationGate,
  type ExplorationGateConfig,
} from "../exploration-gate.js";

const BASE_CONFIG: ExplorationGateConfig = {
  enabled: true,
  minReadOnlyTools: 1,
  exemptTriggers: ["heartbeat", "cron"],
  exemptSubagents: true,
};

describe("ExplorationGate", () => {
  beforeEach(() => {
    __resetExplorationGateForTest();
  });

  it("blocks Edit when no prior read-only tool call in turn", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    const result = gate.checkTool("Edit");
    expect(result.blocked).toBe(true);
    expect(result.message).toContain("Exploration required");
  });

  it("tells the model that a shell read does not count", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    const result = gate.checkTool("exec");
    expect(result.blocked).toBe(true);
    expect(result.message).toContain("does not count");
  });

  it("allows Edit after a Read tool call", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    gate.recordToolCall("Read");
    const result = gate.checkTool("Edit");
    expect(result.blocked).toBe(false);
  });

  // 2026-11-29: a turn's first lookup was wiki_search; it did not count, so two execs were refused.
  it.each(["wiki_search", "wiki_get", "sessions_history"])(
    "counts %s as exploration before exec",
    (tool) => {
      const gate = createExplorationGate(BASE_CONFIG);
      expect(gate.checkTool(tool).blocked).toBe(false);
      gate.recordToolCall(tool);
      expect(gate.checkTool("exec").blocked).toBe(false);
    },
  );

  it("allows Read without prior exploration", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    const result = gate.checkTool("Read");
    expect(result.blocked).toBe(false);
  });

  it("allows Grep without prior exploration", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("Grep").blocked).toBe(false);
  });

  it("allows Glob without prior exploration", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("Glob").blocked).toBe(false);
  });

  it("blocks Write when no prior read-only tool", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("Write").blocked).toBe(true);
  });

  it("blocks Bash when no prior read-only tool", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("Bash").blocked).toBe(true);
  });

  it("skips gate for heartbeat triggers", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    const result = gate.checkTool("Edit", { trigger: "heartbeat" });
    expect(result.blocked).toBe(false);
  });

  it("skips gate for cron triggers", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("Edit", { trigger: "cron" }).blocked).toBe(false);
  });

  it("skips gate for subagents when exemptSubagents=true", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("Edit", { isSubagent: true }).blocked).toBe(false);
  });

  it("enforces gate for subagents when exemptSubagents=false", () => {
    const gate = createExplorationGate({ ...BASE_CONFIG, exemptSubagents: false });
    expect(gate.checkTool("Edit", { isSubagent: true }).blocked).toBe(true);
  });

  it("skips gate when disabled", () => {
    const gate = createExplorationGate({ ...BASE_CONFIG, enabled: false });
    expect(gate.checkTool("Edit").blocked).toBe(false);
  });

  it("resets turn counter", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    gate.recordToolCall("Read");
    expect(gate.checkTool("Edit").blocked).toBe(false);
    gate.resetTurn();
    expect(gate.checkTool("Edit").blocked).toBe(true);
  });

  it("Grep counts as read-only", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    gate.recordToolCall("Grep");
    expect(gate.checkTool("Edit").blocked).toBe(false);
  });

  it("Glob counts as read-only", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    gate.recordToolCall("Glob");
    expect(gate.checkTool("Write").blocked).toBe(false);
  });

  it("unknown tools pass through: only the listed mutating tools are gated", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("SomeNewTool").blocked).toBe(false);
  });

  it("respects minReadOnlyTools > 1", () => {
    const gate = createExplorationGate({ ...BASE_CONFIG, minReadOnlyTools: 2 });
    gate.recordToolCall("Read");
    expect(gate.checkTool("Edit").blocked).toBe(true);
    gate.recordToolCall("Grep");
    expect(gate.checkTool("Edit").blocked).toBe(false);
  });

  it("takes back a read that was refused after all, and nothing else", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    gate.forgetToolCall("Read");
    gate.recordToolCall("Read");
    gate.recordToolCall("Grep");
    gate.forgetToolCall("Edit");
    expect(gate.getTurnReadOnlyCount()).toBe(2);
    gate.forgetToolCall("Grep");
    expect(gate.getTurnReadOnlyCount()).toBe(1);
  });

  it("tracks count correctly", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.getTurnReadOnlyCount()).toBe(0);
    gate.recordToolCall("Read");
    expect(gate.getTurnReadOnlyCount()).toBe(1);
    gate.recordToolCall("Edit"); // mutating doesn't count
    expect(gate.getTurnReadOnlyCount()).toBe(1);
    gate.recordToolCall("Grep");
    expect(gate.getTurnReadOnlyCount()).toBe(2);
  });
});

// 2026-12-20: a mega-chat wake turn opened with `openclaw-ticket.mjs read <key> 1`. The gate refused it, the model
// read 12 lines of the tool's source only to pass, and the two extra rounds cost 11 of the turn's 16 minutes.
describe("ExplorationGate counts a read of the ticket tool as exploration", () => {
  const TICKET =
    "node /home/u/src/tinkerclaw/dist/extensions/tinkerclaw-megachat/cli/openclaw-ticket.mjs";

  beforeEach(() => {
    __resetExplorationGateForTest();
  });

  it.each([
    "read mxvobpwx 1",
    "read agent:main:tinker:mxvobpwx",
    "list --json",
    "sweep",
    "sweep --all",
    "need list --all",
    "card list --all --json",
    "card show t-mxvzp1hl0ilm",
    "report list",
    "card stuck",
    "card stuck acme",
    "card stuck acme 2>&1 | head -40",
    "read mxvzp0qf 1 2>&1 | head -60",
    "card list 2>/dev/null | head -40",
    "sweep | tail -n 30",
  ])("passes `openclaw-ticket.mjs %s` and counts it as a read", (sub) => {
    const gate = createExplorationGate(BASE_CONFIG);
    const params = { command: `${TICKET} ${sub}` };
    expect(gate.checkTool("exec", { sessionKey: "k", params }).blocked).toBe(false);
    gate.recordToolCall("exec", "k", params);
    expect(gate.getTurnReadOnlyCount("k")).toBe(1);
    expect(gate.checkTool("exec", { sessionKey: "k" }).blocked).toBe(false);
  });

  // 2026-12-20, 16:28: the same wake turn, hours later, wrote the read this way and was refused again.
  it("passes the read that first changes folder", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    const command =
      "cd /home/u/src/tinkerclaw/dist/extensions/tinkerclaw-megachat/cli && node openclaw-ticket.mjs read mxvzp0qf 1 2>&1 | head -60";
    expect(gate.checkTool("exec", { params: { command } }).blocked).toBe(false);
  });

  // A checkout in a folder with a space: the contract prints the tool's path in quotes.
  it.each([
    "node '/home/u/My Tools/cli/openclaw-ticket.mjs' read k 1",
    'node "/home/u/My Tools/cli/openclaw-ticket.mjs" sweep --all 2>&1 | head -40',
    String.raw`node '/home/u/Ann'\''s tools/openclaw-ticket.mjs' card list`,
    "cd '/home/u/My Tools/cli' && node openclaw-ticket.mjs list",
  ])("passes a read with a quoted path: %s", (command) => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("exec", { params: { command } }).blocked).toBe(false);
  });

  it.each([
    "node '/home/u/My Tools/openclaw-ticket.mjs' send k brief.md",
    "node '/home/u/My Tools/openclaw-ticket.mjs' read k; rm x",
    "node '/a'; rm x; echo '/openclaw-ticket.mjs' read k",
    'node "/a/$(rm x)/openclaw-ticket.mjs" read k',
    'node "/a/`rm x`/openclaw-ticket.mjs" read k',
    "node '/a\nrm x\n/openclaw-ticket.mjs' read k",
    "cd '/a' '/b'; rm x && node openclaw-ticket.mjs read k",
  ])("still blocks a quoted path that carries more: %j", (command) => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("exec", { params: { command } }).blocked).toBe(true);
  });

  // 2026-12-22: the contracts write the path of the tool as the shell needs it, so it can be quoted.
  it.each([
    "'/home/u/My files/cli/openclaw-ticket.mjs'",
    String.raw`'/home/u/Ann'\''s files/openclaw-ticket.mjs'`,
    "/home/u/.pnpm/openclaw@2026.4.24/cli/openclaw-ticket.mjs",
  ])("passes a read of the tool at %s", (cli) => {
    const gate = createExplorationGate(BASE_CONFIG);
    const params = { command: `node ${cli} list` };
    expect(gate.checkTool("exec", { params }).blocked).toBe(false);
    const send = { command: `node ${cli} send k brief.md` };
    expect(gate.checkTool("exec", { params: send }).blocked).toBe(true);
  });

  it("passes the same read through Bash", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("Bash", { params: { command: `${TICKET} read k 1` } }).blocked).toBe(
      false,
    );
  });

  it.each([
    "send mxvobpwx brief.md --ask go",
    'delegate "t" brief.md --ask go',
    "open title",
    "need add --title x",
    "need drop n1",
    "wake",
    "read mxvobpwx 1; rm -rf /tmp/x",
    "read mxvobpwx 1 && touch x",
    "read mxvobpwx 1 | sh",
    "read mxvobpwx 1 | head -5 | sh",
    "read mxvobpwx 1 | head -5; rm x",
    "read mxvobpwx 1 2>&1 | tee out.txt",
    "read mxvobpwx 1 2> out.txt",
    "card step t-1 s1 --done --proof x",
    "card say t-1 x",
    "card stuck --send",
    "card stuck acme --send",
    "card stuck --send acme 2>&1 | head -5",
    "card stuck acme; rm x",
    "report open k",
    "read mxvobpwx 1 > out.txt",
    "read $(cat k)",
    "read `cat k`",
    "read mxvobpwx 1\nrm x",
  ])("still blocks `openclaw-ticket.mjs %s` and does not count it", (sub) => {
    const gate = createExplorationGate(BASE_CONFIG);
    const params = { command: `${TICKET} ${sub}` };
    expect(gate.checkTool("exec", { sessionKey: "k", params }).blocked).toBe(true);
    gate.recordToolCall("exec", "k", params);
    expect(gate.getTurnReadOnlyCount("k")).toBe(0);
  });

  it.each(["rm -rf x && ", "cd $(pwd) && ", "cd /tmp; ", "cd /tmp && rm x && "])(
    "still blocks a ticket read behind `%s`",
    (before) => {
      const gate = createExplorationGate(BASE_CONFIG);
      const command = `${before}node openclaw-ticket.mjs read k 1`;
      expect(gate.checkTool("exec", { params: { command } }).blocked).toBe(true);
    },
  );

  it("blocks another script that only names the ticket tool as an argument", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    for (const command of [
      "node /tmp/x.mjs /a/openclaw-ticket.mjs read k 1",
      "node '/tmp/x y.mjs' /a/openclaw-ticket.mjs read k 1",
      "node '/tmp/x y.mjs' '/a/openclaw-ticket.mjs' read k 1",
      "node '/a b/openclaw-ticket.mjs read k 1",
    ]) {
      expect(gate.checkTool("exec", { params: { command } }).blocked).toBe(true);
    }
  });

  it("judges an edit by its name, whatever its params say", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    expect(gate.checkTool("edit", { params: { command: `${TICKET} read k 1` } }).blocked).toBe(
      true,
    );
  });
});

describe("ExplorationGate counts reads per chat", () => {
  beforeEach(() => {
    __resetExplorationGateForTest();
  });

  it("another chat's new turn does not reset this chat's reads", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    gate.recordToolCall("read", "agent:main:tinker:a");
    gate.resetTurn("agent:main:orchestrator");
    expect(gate.checkTool("exec", { sessionKey: "agent:main:tinker:a" }).blocked).toBe(false);
  });

  it("a read in one chat does not unlock exec in another", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    gate.recordToolCall("read", "agent:main:tinker:a");
    expect(gate.checkTool("exec", { sessionKey: "agent:main:tinker:b" }).blocked).toBe(true);
    expect(gate.checkTool("exec", { sessionKey: "agent:main:tinker:a" }).blocked).toBe(false);
  });

  it("a gate built by a later register() sees the reads recorded through the first", () => {
    const first = createExplorationGate(BASE_CONFIG);
    first.recordToolCall("read", "agent:main:tinker:a");
    const second = createExplorationGate(BASE_CONFIG);
    expect(second.checkTool("exec", { sessionKey: "agent:main:tinker:a" }).blocked).toBe(false);
  });

  it("a chat's own new turn clears its reads", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    gate.recordToolCall("read", "agent:main:tinker:a");
    gate.resetTurn("agent:main:tinker:a");
    expect(gate.checkTool("exec", { sessionKey: "agent:main:tinker:a" }).blocked).toBe(true);
  });

  it("forgets the chat that read least recently once 512 chats are tracked", () => {
    const gate = createExplorationGate(BASE_CONFIG);
    for (let i = 0; i <= 512; i++) {
      gate.recordToolCall("read", `chat-${i}`);
    }
    expect(gate.getTurnReadOnlyCount("chat-0")).toBe(0);
    expect(gate.getTurnReadOnlyCount("chat-1")).toBe(1);
    expect(gate.getTurnReadOnlyCount("chat-512")).toBe(1);
  });
});

describe("a shell call that only looks (2026-12-20)", () => {
  beforeEach(() => {
    __resetExplorationGateForTest();
  });
  const gate = () => createExplorationGate(BASE_CONFIG);
  it.each([
    "df -h /",
    "free -g",
    "systemctl --user show openclaw-gateway -p ActiveEnterTimestamp",
    "journalctl --user-unit openclaw-gateway --since -5min | tail -20",
    "find /a -maxdepth 1 -type f -name '*.md' | wc -l",
    'jarvis "The disk is at seventy-one percent, sir."',
    "uptime 2>/dev/null",
    'echo "Watt vs watt-hour: power vs energy"',
    "echo draft",
    "ls -l /a | sort -k5,5 -rn | uniq -c -f 1 | head",
    "nvidia-smi --query-gpu=name,memory.used --format=csv,noheader -i 0",
    "nvidia-smi -q -d MEMORY,UTILIZATION",
    "nvidia-smi --query --display=MEMORY",
    "nvidia-smi",
    "hostname -f",
  ])("passes before any read and is not counted: %s", (command) => {
    const g = gate();
    expect(g.checkTool("exec", { sessionKey: "s", params: { command } }).blocked).toBe(false);
    g.recordToolCall("exec", "s", { command });
    expect(g.getTurnReadOnlyCount("s")).toBe(0);
  });
  it.each([
    "rm -rf /tmp/x",
    "df -h > /tmp/out",
    "df; rm x",
    "cat a && rm b",
    "ls $(rm x)",
    "find /a -delete",
    "find /a -exec rm {} ;",
    "systemctl --user restart openclaw-gateway",
    "date -s 2020-01-01",
    "hostname evil",
    "journalctl --vacuum-time=1s",
    "ls | xargs rm",
    'jarvis "$(rm x)"',
    "ip route add 1.2.3.4 dev eth0",
    "echo hi > /tmp/x",
    'python3 -c "print(0.17*640)"',
    "cat a | sort -o b",
    "cat a | sort -ro b",
    "cat a | sort '-o' b",
    "cat a | sort --output=b",
    "cat a | sort --compress-program=/tmp/x",
    "cat a | uniq - b",
    "nvidia-smi -q -f /tmp/x",
    "nvidia-smi --filename=/tmp/x",
    "nvidia-smi -pl 100",
    "nvidia-smi drain -p 0 -m 1",
    "hostname -b",
    "hostname --boot",
  ])("still waits for a read: %s", (command) => {
    expect(gate().checkTool("exec", { sessionKey: "s", params: { command } }).blocked).toBe(true);
  });
});
