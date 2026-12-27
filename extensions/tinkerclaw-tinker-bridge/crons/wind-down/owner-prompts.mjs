#!/usr/bin/env node
/**
 * The owner's own words in a time window: the raw material of the nightly reflection (wind-down).
 *
 * FOR    wind-down reflects on what the owner asked for, why, and how the day went. It needs the
 *        prompts the owner typed, once each, without the wrappers the gateway puts around a turn and
 *        without the prompts that agents, jobs and the gateway itself put into a chat.
 * FROM   Where TinkerClaw keeps chat transcripts: the Claude Code transcripts of the chat workers
 *        (`$CLAUDE_CONFIG_DIR` or `~/.claude`, then `projects/<folder>/*.jsonl`) and the gateway's
 *        session files (`$OPENCLAW_STATE_DIR` or `~/.openclaw`, then `agents/<agent>/sessions/*.jsonl`).
 *        The gateway stamps each prompt a person sends from a chat with `[Tue 2026-10-27 21:04 GMT+1] `
 *        (src/gateway/server-methods/agent-timestamp.ts). A terminal session's prompts carry no stamp
 *        and are not read. Agent-written turns are recognised by the openings src/shared/prompt-envelope.ts
 *        lists, and the blocks appended after the owner's words are the ones
 *        src/shared/appended-prompt-blocks.ts lists. A forked or resumed chat copies its history, so a
 *        prompt is kept once (date, minute and words).
 * CHANGE When the stamp format or those markers change, the count drops to zero. Zero prompts on a day
 *        the gateway served chats means this probe broke, not that the day was quiet. Keep the patterns
 *        below in step with the two files named above.
 *
 * The time zone label in the stamp is what the gateway printed for the owner's zone: `GMT+2`, `UTC`, or
 * an abbreviation such as `PDT`. An abbreviation is resolved in `--tz` (default: this machine's zone).
 *
 * Usage: node owner-prompts.mjs --since <ISO> [--until <ISO>] [--tz <IANA>] [--dir <folder>]... [--json]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordMs, transcriptLines } from "../transcripts.mjs";

/** The delivery stamp at the start of a line: `[Tue 2026-10-27 21:04 GMT+1] `. */
const STAMP = /^\[(\w{3}) (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([^\]\n]+)\] ?/gm;

/** Blocks the gateway appends after the owner's words (src/shared/appended-prompt-blocks.ts). */
const APPENDED_BLOCKS = [
  /\n\s*-{3,}\s*\n+\s*\*\*After your reply, append a 🌿 FRACTAL/,
  /\n\s*-{3,}\s*\n+\s*⟦FRACTAL-DOCTRINE⟧/,
  /\s*<!-- TINKERCLAW chat-row contract -->/,
  /\n\s*\[Bootstrap truncation warning\]/,
  /\s*<megachat_front_desk>(?:(?!<megachat_front_desk>)[\s\S])*<\/megachat_front_desk>\s*$/,
];

/** Wrappers that can sit in front of the words (src/shared/prompt-envelope.ts). */
const HEAD_WRAPPERS = [
  /^\s*Sender \(untrusted metadata\):\s*```json[\s\S]*?```\s*/,
  /^\s*(?:System: |System \(untrusted\): \[[^\]\n]*\d{4}-\d{2}-\d{2})[^\n]*(?:\nSystem(?: \(untrusted\))?: [^\n]*)*/,
  /^\s*Note: The previous agent run was aborted by the user\.[^\n]*/,
];

/** Whole blocks that can sit in front of the delivery stamp (src/shared/appended-prompt-blocks.ts), besides those. */
const LEADING_BLOCKS = [
  /^\s*<(moral_code|turn_context|earlier_conversation|recipe_advice|butler_contract|ticket_contract|slave_contract|master_sheet)\b[^>\n]*>[\s\S]*?<\/\1>\s*/,
  /^\s*\[Background Fractal reflection on an earlier turn of this chat\.[\s\S]*?\n---\n\s*/,
  /^\s*(?:\[media attached[^\n]*\n)+(?:To send an image back, [^\n]*\n)?/,
];

/** The sender block of a web prompt, right in front of its delivery stamp. */
const SENDER_BEFORE_STAMP =
  /Sender \(untrusted metadata\):\s*```json(?:(?!```)[\s\S])*```\s*(?=\[\w{3} \d{4}-\d{2}-\d{2} )/g;
/** What the sender block says of a prompt typed in the chat page. */
const TYPED_IN_CHAT = '"label": "Tinker UI (webchat-ui)"';

/** A turn no person wrote, by its opening (prompt-envelope.ts AGENT_OPENING). */
const AGENT_OPENING =
  /^(?:⟦(?:AGENT|OVERSEER)\b|\[System\b|\[inject(?:ed)?\b|\(System\)(?:\s|$)|<cross-session-message\b|<task-notification\b|<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>|\[Subagent Context\]|\(AGENT\)(?:\s|$)|Agent-to-agent announce step\.|From the [^\n]+ ticket \(agent:main:tinker:[^\s)]+\), not from the architect\.|You are the slave of the [^\n]+ worker|Order from your master chat \(Jarvis\)\.|\[Family deck\] [^\n]+ pressed Send on the family deck page|\[Quote Studio\] [^\n]+ pressed Send on the Quote Studio page|\[Deck 2 ·|Relaunched by Jarvis: at [^\n]+ a gateway restart's drain held the turn|Your last turn ended on a tool result with no answer|Bug for this ticket, from the mega-chat|(?:Mega-chat|Owner|Lane [A-Z]|Butler (?:call|handoff)|Recovery note|Note from the SprintPaper release desk)\s*[:, ]|Update profile `|\*\*Jarvis:\*\*|You've hit your (?:5-hour|weekly|session) limit|🤖)/i;
/** Observed worker-to-worker rows that still carry a Tinker stamp (2026-12-23: 321 candidates, mostly these).
 *  "From the" counts only in its full handoff shape, naming the ticket key (2026-12-24: the bare words also
 *  dropped owner prompts that begin "From the ..."). */
const WORKER_HANDOFF =
  /^(?:From the [^\n]{1,120}? ticket \((?:agent:main:tinker:)?m[a-z0-9]{5,}\)|From mx[a-z0-9]+ |TURN s\d+ of|# (?:plants-100|Order s\d+)|ORBIS Projects \(ticket |🪙 |🗺️ |💧 |night-ready |\[from |Roads \(|Nav to |READY —|READY s\d+|READY from |READY for |READY \(|READY [a-f0-9]{6,16}\b|Forest ticket m[a-z0-9]{5,}|Nav handoff recorded|From plants \(|From forest \(|Ledger (?:parts layout is LIVE|growth \d+ h after)|\[s20 |\[Supervisor\]|🌡️ Desk1 |\{"sessionKey": |\[b3 loading |editor \(mx|Add-on to my seq |From (?:s23|SKY|geo|IT |ticket |b3 |walls |nav |water |coins |mill |B5 |lane |zones ) |⟦Offload worker⟧|From ticket m[a-z0-9]+|Installer \(mx|Nav \(mx|Stuck sweep,|Pi nightly backup \d{4}-|Pi backup rerun|\[s17 |\[lane\]|\[meat-|Shared build files now include|Verified LIVE on the served page|From B2 \(|People-far \(|Loading \(mx|Note from my[0-9a-z]+|\[Tinker page in )/i;
/** Claude SDK puts worker turns in a user row, with the subagent label BEFORE the Tinker stamp. */
const SUBAGENT_CONTEXT = /<turn_context>[\s\S]*?## Subagent Context[\s\S]*?<\/turn_context>/i;
/** A worker's own background turn (prompt-envelope.ts BG_TURN). */
const BG_TURN = /\[bg-turn bgt-[a-z0-9-]+\]/;

/** Minutes east of UTC for `GMT+2`, `UTC-5:30`, `UTC`; undefined for an abbreviation like `PDT`. */
export function labelOffsetMinutes(label) {
  const t = String(label).trim();
  if (t === "UTC" || t === "GMT" || t === "Z") {
    return 0;
  }
  const m = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(t);
  if (!m) {
    return undefined;
  }
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

/** What a zone is called at an instant: `GMT-05:00` as "longOffset", `EST` as "short" (as the stamp has it). */
function zoneName(epochMs, timeZone, timeZoneName) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName }).formatToParts(
    new Date(epochMs),
  );
  return parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT";
}

function zoneOffsetMinutes(epochMs, timeZone) {
  return labelOffsetMinutes(zoneName(epochMs, timeZone, "longOffset")) ?? 0;
}

/** The instant a stamp names, and the offset it was printed in. */
export function stampInstant(day, hm, label, timeZone) {
  const wall = Date.parse(`${day}T${hm}:00Z`);
  let offset = labelOffsetMinutes(label);
  if (offset === undefined) {
    // An abbreviation: take the zone's offset at that wall time (twice, so a DST edge settles).
    offset = zoneOffsetMinutes(wall, timeZone);
    offset = zoneOffsetMinutes(wall - offset * 60_000, timeZone);
    // FORK 2026-12-22: when the clocks go back an hour comes twice, and only the abbreviation says which one it was.
    const nameWith = (minutes) => zoneName(wall - minutes * 60_000, timeZone, "short");
    if (nameWith(offset) !== label) {
      const nearby = [-1, 1].map((days) => zoneOffsetMinutes(wall + days * 86_400_000, timeZone));
      offset = nearby.find((minutes) => nameWith(minutes) === label) ?? offset;
    }
  }
  return { epochMs: wall - offset * 60_000, offset };
}

function formatOffset(minutes) {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

function textOf(content) {
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && typeof c === "object" && (c.type ?? "text") === "text")
      .map((c) => String(c.text ?? ""))
      .join(" ");
  }
  return String(content ?? "");
}

function dropHead(text, wrappers) {
  let s = text;
  for (;;) {
    let next = s;
    for (const re of wrappers) {
      next = next.replace(re, "");
    }
    if (next === s) {
      return s.trimStart();
    }
    s = next;
  }
}

/**
 * The stamp the gateway put on this prompt. FORK 2026-12-22 (bug id `pasted-stamp-replaced-the-prompt`): it opens the
 * prompt, behind the blocks that were put in front. The last stamp in the text, which was taken before, is an older one
 * when the owner pasted a line of a chat: the question above it was lost and the rest got the older date.
 */
function deliveryStamp(text) {
  const found = [...text.matchAll(STAMP)];
  const rest = dropHead(text, [...HEAD_WRAPPERS, ...LEADING_BLOCKS]);
  const opening = found.find((m) => m.index === text.length - rest.length);
  if (opening) {
    return opening;
  }
  // Something else opens it: an agent's turn or a job, which nobody typed, or a block without an end mark (a memory pack,
  // an unanswered prompt the gateway puts in front of the next one, something newer than the list above). Then it is the
  // stamp behind the last sender block, else the last one. Behind plain words it is only a quote.
  if (AGENT_OPENING.test(rest) || rest.startsWith("[cron:")) {
    return undefined;
  }
  const sender = [...text.matchAll(SENDER_BEFORE_STAMP)].at(-1);
  const behindSender = sender && found.find((m) => m.index === sender.index + sender[0].length);
  return behindSender ?? (/^[<[#]/.test(rest) ? found.at(-1) : undefined);
}

/**
 * The owner's words in one user message, or null when the message is not a stamped prompt a person
 * typed. Returns the stamp's date, minute and zone label with the words.
 */
export function ownerWords(messageText) {
  const m = BG_TURN.test(messageText) ? undefined : deliveryStamp(messageText);
  if (!m) {
    return null;
  }
  // A stamped SDK worker prompt is still a worker prompt, even if its body looks like an owner ask.
  const prefix = messageText.slice(0, m.index);
  if (
    SUBAGENT_CONTEXT.test(prefix) ||
    /Sender \(untrusted metadata\):\s*```json\s*\{\s*"label": "cli"/i.test(prefix)
  ) {
    return null;
  }
  // Ticket-worker turns may have neither provenance nor promptSource. Their retrieved
  // memory prelude sits before the delivery stamp; a genuine UI sender overrides it.
  // Fail closed on an unlabeled prelude, rather than quoting a worker as the owner.
  if (
    /^(?:## From the Shared Memory Bank|## Retrieved Memory Context)/.test(prefix) &&
    !prefix.includes(TYPED_IN_CHAT)
  ) {
    return null;
  }
  let body = messageText.slice(m.index + m[0].length);
  for (const re of APPENDED_BLOCKS) {
    const cut = re.exec(body);
    if (cut) {
      body = body.slice(0, cut.index);
    }
  }
  body = dropHead(body, HEAD_WRAPPERS).trim();
  if (!body || AGENT_OPENING.test(body) || WORKER_HANDOFF.test(body)) {
    return null;
  }
  // FORK 2026-12-24: workers hand over with "From the <lane|ticket|place> ...", in many shapes and with no
  // sender block. The owner may start a prompt the same way, but his carry the chat page's sender label.
  if (/^From the /i.test(body) && !prefix.includes(TYPED_IN_CHAT)) {
    return null;
  }
  return { day: m[2], hm: m[3], label: m[4], text: body };
}

/** Transcript folders on this machine, from the environment or the default homes. */
export function defaultSourceDirs(env = process.env, home = os.homedir()) {
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const stateDir = env.OPENCLAW_STATE_DIR?.trim() || path.join(home, ".openclaw");
  const subdirs = (dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(dir, e.name));
    } catch {
      return [];
    }
  };
  return [
    ...subdirs(path.join(claudeHome, "projects")),
    ...subdirs(path.join(stateDir, "agents")).map((d) => path.join(d, "sessions")),
  ];
}

/**
 * When a prompt reached the chat. FORK 2026-12-22 (bug id `prompt-lost-in-the-first-minute`): the stamp only names the
 * minute it was sent, so a prompt sent right after a run had started looked older than that run, and the next one left
 * it out. The record has the moment it was written, and that decides whether a run could read it. A record written more
 * than a day after the stamp is an old prompt in a copy or a replay: then, and without a date, the end of that minute.
 */
function arrivedMs(stampMs, writtenMs) {
  const waited = writtenMs - stampMs;
  return waited >= 0 && waited <= 86_400_000 ? writtenMs : stampMs + 59_999;
}

/** Every owner prompt that arrived in [sinceMs, untilMs], in the order they were sent, each once. */
export async function collectOwnerPrompts({ dirs, sinceMs, untilMs, timeZone }) {
  const found = new Map();
  // A file last written before the window holds no prompt from inside it (one hour of slack).
  const fileCutoff = sinceMs - 3_600_000;
  for (const dir of dirs) {
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const name of names) {
      if (/\.trajectory\.|\.deleted|checkpoint/.test(name)) {
        continue;
      }
      const file = path.join(dir, name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (stat.mtimeMs < fileCutoff) {
        continue;
      }
      for await (const line of transcriptLines(file)) {
        if (!line.includes('"role":"user"')) {
          continue;
        }
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        // API request snapshots repeat a user-role message but are not new turns. In
        // particular they copy bridge replays with old owner stamps and sender labels.
        if (
          record.type === "api-request-blob" ||
          (record.type && !["user", "message"].includes(record.type))
        ) {
          continue;
        }
        const message = record?.message;
        if (!message || message.role !== "user") {
          continue;
        }
        // Cross-session sends are stamped like owner turns. Provenance, when present, wins over text.
        if (message.provenance?.kind === "inter_session") {
          continue;
        }
        const content = textOf(message.content);
        // A bridge replay or agent-to-agent reply can quote an earlier Tinker UI sender.
        // That quoted label is not evidence that the present SDK turn came from the owner.
        if (
          record.promptSource === "sdk" &&
          (content.startsWith('<earlier_conversation source="tinkerclaw-bridge">') ||
            /^<turn_context>[\s\S]*?Agent-to-agent reply step:/.test(content))
        ) {
          continue;
        }
        // Claude SDK worker prompts can lack provenance and carry the same delivery stamp.
        // Owner turns in this transport have an explicit Tinker UI sender before that stamp.
        if (record.promptSource === "sdk" && !content.includes(TYPED_IN_CHAT)) {
          continue;
        }
        const words = ownerWords(content);
        if (!words) {
          continue;
        }
        const { epochMs, offset } = stampInstant(words.day, words.hm, words.label, timeZone);
        const arrived = arrivedMs(epochMs, recordMs(record));
        // FORK 2026-12-22 (bug id `prompts-merged-by-their-opening`): all the words. By the first 120 characters, two
        // prompts of one minute with the same opening were one, and the second was lost.
        const key = `${words.day} ${words.hm} ${words.text}`;
        const copy = found.get(key);
        if (copy) {
          copy.arrived = Math.min(copy.arrived, arrived); // the gateway's copy is written before the worker's
          continue;
        }
        found.set(key, {
          arrived,
          prompt: {
            when: `${words.day}T${words.hm}${formatOffset(offset)}`,
            epochMs,
            chat: path.basename(name, ".jsonl").slice(0, 8),
            text: words.text,
          },
        });
      }
    }
  }
  return [...found.values()]
    .filter(({ arrived }) => arrived >= sinceMs && arrived <= untilMs)
    .toSorted((a, b) => a.prompt.epochMs - b.prompt.epochMs || a.arrived - b.arrived)
    .map(({ prompt }) => prompt);
}

function parseWhen(value) {
  const s = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00` : value; // a bare date is local midnight
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {
    throw new Error(`not a date or ISO time: ${value}`);
  }
  return ms;
}

function parseArgs(argv) {
  const args = { dirs: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      args.json = true;
    } else if (a === "--since" || a === "--until" || a === "--tz" || a === "--dir") {
      const v = argv[++i];
      if (v === undefined) {
        throw new Error(`${a} needs a value`);
      }
      if (a === "--dir") {
        args.dirs.push(v);
      } else {
        args[a.slice(2)] = v;
      }
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!args.since) {
    throw new Error("--since is required");
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const timeZone = args.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const sinceMs = parseWhen(args.since);
  const untilMs = args.until ? parseWhen(args.until) : Date.now();
  const dirs = args.dirs.length > 0 ? args.dirs : defaultSourceDirs();
  const prompts = await collectOwnerPrompts({ dirs, sinceMs, untilMs, timeZone });
  if (args.json) {
    process.stdout.write(
      `${JSON.stringify(
        prompts.map(({ when, chat, text }) => ({ when, chat, text })),
        null,
        1,
      )}\n`,
    );
  } else {
    for (const p of prompts) {
      process.stdout.write(
        `${p.when.slice(0, 10)} ${p.when.slice(11, 16)} [${p.chat}] ${p.text.replace(/\s+/g, " ").slice(0, 400)}\n`,
      );
    }
  }
  process.stderr.write(
    `-- ${prompts.length} owner prompts between ${new Date(sinceMs).toISOString()} and ${new Date(untilMs).toISOString()} from ${dirs.length} folders\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`owner-prompts: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
