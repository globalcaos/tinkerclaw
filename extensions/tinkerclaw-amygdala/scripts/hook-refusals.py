#!/usr/bin/env python3
"""Every step the hard-rule hook refused, as JSON lines, from the chat transcripts.

    nice python3 -I hook-refusals.py LIST_OF_FILES > refusals.jsonl

What it is for: the hook's own log (hook-decisions.jsonl) is rotated, so it holds a day or two. The refusals themselves
stay in the transcripts, as the error text the agent got. LIST_OF_FILES names the transcripts to read, one path a line;
make it with a fast search first, because the folders hold many gigabytes:

    rg -l -F -e 'AMYGDALA hard rule (AEGIS) [' -e 'AMYGDALA AEGIS [' ~/.claude/projects -g '*.jsonl' > files.txt

The second phrase is the wording before 2026-10-15. One line per refused call: ts, rule, tool, command, code (the one-time
Allow code), session, tid. The command may hold private text: the output is for this machine only, never for a repository.
Read by replay-stops.mts (`--refusals`).
"""
import json
import re
import sys

MARKS = (b"AMYGDALA hard rule (AEGIS) [", b"AMYGDALA AEGIS [")
RULE = re.compile(r"AMYGDALA (?:hard rule \(AEGIS\)|AEGIS) \[([A-Z_]+)\]")
CALL_ID = re.compile(rb'"id":"(toolu_[A-Za-z0-9_]+)"')


def text_of(content):
    if isinstance(content, str):
        return content
    return "\n".join(x.get("text", "") for x in content or [] if isinstance(x, dict))


def calls_in(line):
    try:
        blocks = json.loads(line)["message"]["content"]
    except (ValueError, KeyError, TypeError):
        return {}
    return {b["id"]: b for b in blocks if isinstance(b, dict) and b.get("type") == "tool_use"}


def scan(path, seen):
    recent = {}  # the last raw lines that hold a call, so a refusal finds the command it refused
    with open(path, "rb") as fh:
        for line in fh:
            if b'"tool_use"' in line and b'"type":"assistant"' in line:
                for m in CALL_ID.finditer(line):
                    recent[m.group(1).decode()] = line
                while len(recent) > 60:
                    del recent[next(iter(recent))]
            if b'"tool_result"' not in line or not any(m in line for m in MARKS):
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            content = (row.get("message") or {}).get("content")
            for b in content if isinstance(content, list) else []:
                # A refusal is an error whose text starts with the hook's own words; a transcript that quotes one is not.
                if b.get("type") != "tool_result" or b.get("is_error") is not True:
                    continue
                said = text_of(b.get("content"))
                hit = RULE.search(said)
                if not hit or len(said) > 6000 or not re.match(r"\s*(?:PreToolUse:|AMYGDALA |Hook)", said):
                    continue
                tid = b.get("tool_use_id")
                if tid in seen:
                    continue
                seen.add(tid)
                call = calls_in(recent[tid]).get(tid, {}) if tid in recent else {}
                args = call.get("input") or {}
                code = re.search(r"allow (AEGIS-\w+)", said)
                yield {
                    "ts": row.get("timestamp"),
                    "rule": hit.group(1),
                    "tool": call.get("name"),
                    "command": args.get("command") or json.dumps(args),
                    "code": code and code.group(1),
                    "session": row.get("sessionId"),
                    "tid": tid,
                }


def main():
    seen = set()
    with open(sys.argv[1], encoding="utf-8") as names:
        for path in (n.strip() for n in names):
            try:
                for r in scan(path, seen):
                    print(json.dumps(r, ensure_ascii=False), flush=True)
            except OSError as err:
                print(f"{path}: {err}", file=sys.stderr)


if __name__ == "__main__":
    main()
