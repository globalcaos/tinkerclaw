#!/usr/bin/env python3
"""Stop hook: refuse a turn that ends on the bare text "No response requested."

Why: four sightings (2026-09-23, 10-05, 10-12, 10-13). On 10-13 the owner asked for a
cleanup the turn had proposed; the turn listed the targets, then signed off with this
phrase and did nothing. A line the owner types is always a task; the legit silence token
in TinkerClaw is NO_REPLY, never this phrase.
"""
import json, sys

PHRASE = "no response requested."

def last_assistant_text(path):
    text = None
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if d.get("type") != "assistant":
                continue
            for c in (d.get("message") or {}).get("content") or []:
                if isinstance(c, dict) and c.get("type") == "text" and c.get("text", "").strip():
                    text = c["text"]
    return text

def main():
    try:
        ev = json.load(sys.stdin)
    except ValueError:
        return 0
    if ev.get("stop_hook_active"):
        return 0
    msg = ev.get("last_assistant_message")
    if not msg and ev.get("transcript_path"):
        try:
            msg = last_assistant_text(ev["transcript_path"])
        except OSError:
            return 0
    if msg and msg.strip().lower() == PHRASE:
        print(json.dumps({"decision": "block", "reason":
            "'No response requested.' is forbidden: the owner's line is a task. "
            "Resume the open task with a tool call, or answer in one line what was done."}))
    return 0

if __name__ == "__main__":
    sys.exit(main())
