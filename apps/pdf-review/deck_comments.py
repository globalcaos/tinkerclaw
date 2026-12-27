"""Path-keyed slide comments. The HTTP handler locks the read/compare/replace transaction."""
import hashlib
import json
import time
import uuid

import marked_copy  # the reviewer tag, one setting per host


def sidecar(state, where):
    key = hashlib.sha256(where.encode("utf-8")).hexdigest()
    return state / "deck-comments" / (key + ".json")


def load(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"rev": 0, "comments": []}
    # A damaged file is never equivalent to a new deck. Preserve it for recovery.
    if (not isinstance(data, dict) or type(data.get("rev")) is not int
            or not isinstance(data.get("comments"), list) or not isinstance(data.get("applied", []), list)
            or not isinstance(data.get("pending", []), list)):
        raise ValueError("invalid deck comments file")
    for entry in data.get("pending", []):
        if (not isinstance(entry, dict) or type(entry.get("at")) is not int or type(entry.get("mtime")) is not int
                or not isinstance(entry.get("job"), str) or not isinstance(entry.get("ids"), list)
                or not all(isinstance(cid, str) for cid in entry["ids"])):
            raise ValueError("invalid deck Apply round")
    return data


def sent_ids(state):
    return {cid for press in state.get("pending", []) for cid in press["ids"]}


def press(state, job, target):
    """The prep can run later. Its exact set of notes stays read-only until this round ends."""
    sent = sent_ids(state)
    ids = [c["id"] for c in state["comments"] if c["id"] not in sent and c["note"].strip()]
    state.setdefault("pending", []).append({"job": job, "at": time.time_ns(),
                                           "mtime": target.stat().st_mtime_ns, "ids": ids})


def reconcile(state, target, ttl):
    """Retire only presses followed by a rewrite. A timeout alone releases the notes."""
    if not state.get("pending"):
        return False
    mtime = target.stat().st_mtime_ns
    now = time.time_ns()
    # One observed rewrite answers at most the oldest round; later rounds are rebased so they need their own rewrite
    # (two overlapping presses, one save: the second round's notes must not turn "applied" unseen). Like md2pdf
    # release_flag, which removes only the oldest press.
    pending, applied, retired = [], set(), False
    for entry in state["pending"]:
        expires = entry["at"] + ttl * 1_000_000_000
        if not retired and max(entry["at"], entry["mtime"]) < mtime <= expires:
            applied.update(entry["ids"])
            retired = True
        elif now < expires:
            pending.append({**entry, "mtime": mtime} if retired else entry)
    if len(pending) == len(state["pending"]):
        return False
    state["pending"] = pending
    if applied:
        state.setdefault("applied", []).extend(c for c in state["comments"] if c["id"] in applied)
        state["comments"] = [c for c in state["comments"] if c["id"] not in applied]
        state["rev"] += 1
    return True


def _comment(item):
    if not isinstance(item, dict):
        raise ValueError("expected a comment object")
    index = item.get("index")
    if type(index) is not int or index < 0:
        raise ValueError("expected a zero-based slide index")
    cid = item.get("id")
    if not isinstance(cid, str) or not cid.strip():
        raise ValueError("expected a comment id")
    at = item.get("at", int(time.time() * 1000))
    if type(at) not in (int, str):
        raise ValueError("expected a timestamp")
    text = {key: item.get(key, "") for key in ("quote", "before", "after", "note")}
    if not all(isinstance(value, str) for value in text.values()) or "note" not in item:
        raise ValueError("expected a note and text fields")
    return {"id": cid, "index": index, **text, "at": at, "author": marked_copy.tag()}


def change(current, request):
    """Clients can submit the edited list or a single add, edit or delete operation."""
    op = request.get("op")
    if op is None:
        items = request.get("comments")
        if not isinstance(items, list):
            raise ValueError("expected a comments list")
    else:
        items = current["comments"].copy()
        patch = request.get("comment", {})
        if not isinstance(patch, dict):
            raise ValueError("expected a comment object")
        if op == "add":
            items.append({"id": uuid.uuid4().hex, **patch})
        elif op in ("edit", "delete"):
            cid = request.get("id", patch.get("id"))
            pos = next((i for i, item in enumerate(items) if item["id"] == cid), None)
            if pos is None:
                raise ValueError("unknown comment id")
            if op == "edit":
                items[pos] = {**items[pos], **patch, "id": cid}
            else:
                items.pop(pos)
        else:
            raise ValueError("unknown comment operation")
    comments = [_comment(item) for item in items]
    if len({c["id"] for c in comments}) != len(comments):
        raise ValueError("duplicate comment id")
    by_id = {c["id"]: c for c in comments}
    if any(c["id"] in by_id for c in current.get("applied", [])):
        raise ValueError("comment already applied")
    sent = sent_ids(current)
    if any(c["id"] in sent and by_id.get(c["id"]) != c for c in current["comments"]):
        raise ValueError("comment already sent to the chat")
    return {**current, "rev": current["rev"] + 1, "comments": comments}
