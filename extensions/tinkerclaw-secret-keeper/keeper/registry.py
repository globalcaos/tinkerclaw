"""Registry of secrets: one card per secret saying what it is, where it lives, who uses it and how bad a leak would be.
FOR: the owner needs one place that lists every secret the keeper knows of, with its context, its use and its level,
     so that a leak can be judged and a secret kept in the open is a choice and not an accident. The agent may
     suggest a card (a proposal); only the owner changes one (accept, reject, edit, import).
DERIVED: a card holds NO value. Every text that reaches a card or a proposal reason passes the scrubber's detector;
     any span refuses the whole change, and the refusal names the field, never its text. The files live in the
     keeper's state folder (`registry.json`, `registry-proposals.json`) and are written through the keeper's own
     atomic 0600 save. A proposal is stored apart and never touches `registry.json`.
CHANGE: levels, kinds, fields and caps are the constants below; the id rule is ID_RE. Another unit calls this
     interface (Registry and its methods): keep their names and shapes. No field text is ever written to the
     ledger: one line per change, (kind of change, card id, by[, proposal id]).
"""
import os
import re
import secrets
import threading
import time
import unicodedata

LEVELS = ("low", "medium", "high", "critical", "unknown")
LEVEL_HELP = {
    "low": "A nuisance if it leaks: nothing of value is lost and it is easily changed.",
    "medium": "Opens one system or account, and a leak can be recovered from.",
    "high": "Touches money, customer data or a company system.",
    "critical": "Opens other secrets, or a leak cannot be undone.",
    "unknown": "Not judged yet: treat it as high until someone sets a level.",
}
KINDS = ("bound", "ssh", "owned", "sealed", "file", "vault")
FIELDS = ("name", "kind", "context", "use", "used_by", "where", "level", "consequence", "replace", "open_by_choice")
TEXT_FIELDS = ("name", "context", "use", "where", "consequence", "replace")
CAPS = {"name": 100, "where": 300, "consequence": 300}
TEXT_CAP = 400  # every other text field, and a proposal's reason
USED_BY_MAX = 20
USED_BY_CAP = 100
REQUIRED = ("name", "kind", "level")
META = ("id", "changed", "changed_by", "source")  # written by the registry; an import of an export may carry them
MAX_PROPOSALS = 200
MAX_IMPORT = 5000
BY_CAP = 100
ID_RE = re.compile(r"^(bound|ssh|owned|sealed|file|vault):[A-Za-z0-9 ._~/@-]{1,200}$")
CTRL = re.compile(r"[\x00-\x1f\x7f]")
ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"


def new_id():
    return "".join(secrets.choice(ALPHABET) for _ in range(8))


def clean_text(text):
    """Plain visible text: control characters become spaces, Unicode format characters (bidi overrides, zero-width
    joiners, BOM) are removed, outer blanks stripped. Same rule as the Door's reasons; not capped here."""
    return "".join(c for c in CTRL.sub(" ", text) if unicodedata.category(c) != "Cf").strip()


class CardError(Exception):
    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status
        self.reason = reason


class Registry:
    def __init__(self, state_dir, load, save, ledger, detect=None, clock=time.time):
        self.load, self.save, self.ledger_fn, self.detect, self.clock = load, save, ledger, detect, clock
        self.path = os.path.join(state_dir, "registry.json")
        self.prop_path = os.path.join(state_dir, "registry-proposals.json")
        self.lock = threading.Lock()

    # ------------------------------------------------------------------ reads
    def cards(self):
        return self.load(self.path)

    def get(self, card_id):
        if not isinstance(card_id, str):
            return None
        return self.cards().get(card_id)

    def proposals(self):
        cards = self.cards()
        out = {}
        for pid, p in self.load(self.prop_path).items():
            out[pid] = dict(p, current=cards.get(p["id"]))
        return out

    # ------------------------------------------------------------------ checks
    def _secret_shaped(self, text):
        return bool(self.detect and text and self.detect(text))

    def _check_id(self, card_id):
        if not isinstance(card_id, str) or not ID_RE.match(card_id):
            raise CardError(400, "a card id is <kind>:<name> with a known kind and up to 200 plain characters")
        if self._secret_shaped(card_id):
            raise CardError(400, "the card id holds a secret-shaped value; a card holds no value")
        return card_id.split(":", 1)[0]

    def _clean_one(self, name, raw):
        """One text: refused when it holds a secret-shaped span, before or after cleaning, before or after the cap."""
        if not isinstance(raw, str):
            raise CardError(400, "field %s must be text" % name)
        full = clean_text(raw)
        out = full[:CAPS.get(name, TEXT_CAP)].strip()
        if self._secret_shaped(raw) or self._secret_shaped(full) or self._secret_shaped(out):
            raise CardError(400, "field %s holds a secret-shaped value; a card holds no value" % name)
        return out

    def _clean_fields(self, fields, kind):
        """Validated, cleaned copy of a partial set of card fields (completeness and the open_by_choice rule are
        checked on the merged card)."""
        if not isinstance(fields, dict):
            raise CardError(400, "fields must be an object")
        unknown = [k for k in fields if k not in FIELDS]
        if unknown:
            raise CardError(400, "unknown field; known fields: " + ", ".join(FIELDS))
        out = {}
        for k, v in fields.items():
            if k in TEXT_FIELDS:
                out[k] = self._clean_one(k, v)
            elif k == "kind":
                if v not in KINDS:
                    raise CardError(400, "kind must be one of " + ", ".join(KINDS))
                if v != kind:
                    raise CardError(400, "the card's kind must equal the prefix of its id")
                out[k] = v
            elif k == "level":
                if not isinstance(v, str) or v not in LEVELS:
                    raise CardError(400, "level must be one of " + ", ".join(LEVELS))
                out[k] = v
            elif k == "used_by":
                if not isinstance(v, list) or len(v) > USED_BY_MAX:
                    raise CardError(400, "used_by is a list of at most %d names" % USED_BY_MAX)
                names = []
                for item in v:
                    if not isinstance(item, str) or len(item) > USED_BY_CAP:
                        raise CardError(400, "each used_by name is text of at most %d characters" % USED_BY_CAP)
                    names.append(self._clean_one("used_by", item))
                out[k] = names
            elif k == "open_by_choice":
                if not isinstance(v, bool):
                    raise CardError(400, "open_by_choice is true or false")
                out[k] = v
        return out

    def _check_whole(self, card):
        for k in REQUIRED:
            if not card.get(k):
                raise CardError(400, "a card needs a name, a kind and a level")
        if card.get("open_by_choice") and not (card["kind"] == "file" and card["level"] == "low"):
            raise CardError(400, "only a file card of level low may be kept in the open by choice")

    def _merge(self, card_id, current, fields, by, source):
        card = dict(current or {})
        card.update(fields)
        self._check_whole(card)
        card.update({"id": card_id, "changed": int(self.clock()), "changed_by": by, "source": source})
        return card

    @staticmethod
    def _by(by):
        return clean_text(str(by))[:BY_CAP] or "-"

    def _ledger(self, *fields):
        self.ledger_fn(*fields)

    # ------------------------------------------------------------------ proposals (the agent)
    def propose(self, card_id, fields, by, reason):
        kind = self._check_id(card_id)
        clean = self._clean_fields(fields, kind)
        reason = self._clean_one("reason", "" if reason is None else reason)
        by = self._by(by)
        with self.lock:
            props = self.load(self.prop_path)
            # refuse now what accept would refuse anyway (it checks again against the card of that time)
            card = dict(self.cards().get(card_id) or {})
            card.update(clean)
            self._check_whole(card)
            old = next((p for p, v in props.items() if v["id"] == card_id and v["by"] == by), None)
            if old is None and len(props) >= MAX_PROPOSALS:
                raise CardError(429, "too many open proposals (%d); wait for the owner" % MAX_PROPOSALS)
            # a replacement gets a NEW id: accept names an id, so the text the owner read is the text that is applied
            pid = new_id()
            while pid in props:
                pid = new_id()
            props.pop(old, None)
            props[pid] = {"id": card_id, "fields": clean, "by": by, "reason": reason, "at": int(self.clock())}
            self.save(self.prop_path, props)
            self._ledger("registry_propose", card_id, by, pid)
        return pid

    # ------------------------------------------------------------------ the owner
    def accept(self, pid, by):
        by = self._by(by)
        with self.lock:
            props = self.load(self.prop_path)
            p = props.get(pid) if isinstance(pid, str) else None
            if p is None:
                raise CardError(404, "no such open proposal")
            cards = self.cards()
            card = self._merge(p["id"], cards.get(p["id"]), p["fields"], by, "proposal")
            cards[p["id"]] = card
            self.save(self.path, cards)
            del props[pid]
            self.save(self.prop_path, props)
            self._ledger("registry_accept", p["id"], by, pid)
        return card

    def reject(self, pid, by):
        by = self._by(by)
        with self.lock:
            props = self.load(self.prop_path)
            p = props.get(pid) if isinstance(pid, str) else None
            if p is None:
                raise CardError(404, "no such open proposal")
            del props[pid]
            self.save(self.prop_path, props)
            self._ledger("registry_reject", p["id"], by, pid)

    def edit(self, card_id, fields, by):
        kind = self._check_id(card_id)
        clean = self._clean_fields(fields, kind)
        by = self._by(by)
        with self.lock:
            cards = self.cards()
            card = self._merge(card_id, cards.get(card_id), clean, by, "owner")
            cards[card_id] = card
            self.save(self.path, cards)
            self._ledger("registry_edit", card_id, by)
        return card

    def import_cards(self, cards_in, by, replace=False):
        """All or nothing: every card is checked before the first is written."""
        if not isinstance(cards_in, list):
            raise CardError(400, "an import is a list of cards")
        if len(cards_in) > MAX_IMPORT:
            raise CardError(413, "an import holds at most %d cards" % MAX_IMPORT)
        by = self._by(by)
        checked, seen = [], set()
        for n, raw in enumerate(cards_in, 1):
            if not isinstance(raw, dict) or "id" not in raw:
                raise CardError(400, "card %d: each card is an object with an id" % n)
            try:
                card_id = raw["id"]
                kind = self._check_id(card_id)
                if card_id in seen:
                    raise CardError(400, "the same id appears twice")
                seen.add(card_id)
                clean = self._clean_fields({k: v for k, v in raw.items() if k not in META}, kind)
                self._check_whole(clean)
            except CardError as e:
                raise CardError(e.status, "card %d: %s; nothing was imported" % (n, e.reason)) from None
            checked.append((card_id, clean))
        out = {"added": 0, "kept": 0, "replaced": 0}
        with self.lock:
            cards = self.cards()
            changed = []
            for card_id, clean in checked:
                if card_id in cards and not replace:
                    out["kept"] += 1
                    continue
                out["replaced" if card_id in cards else "added"] += 1
                cards[card_id] = self._merge(card_id, None, clean, by, "import")
                changed.append(card_id)
            if changed:
                self.save(self.path, cards)
            for card_id in changed:
                self._ledger("registry_import", card_id, by)
        return out

    # ------------------------------------------------------------------ judgements for the caller
    def lowers_critical(self, card_id, fields):
        """True when the change would move a card whose level is critical to any other level."""
        current = self.get(card_id)
        if not current or current.get("level") != "critical" or not isinstance(fields, dict):
            return False
        return "level" in fields and fields["level"] != "critical"

    @staticmethod
    def flags(card):
        out = []
        level, kind = card.get("level"), card.get("kind")
        if level == "unknown":
            out.append("level unknown: judge how bad a leak would be")
        if kind == "file" and level in ("medium", "high", "critical"):
            out.append("a file above level low: it belongs in the vault")
        if kind == "file" and level == "low" and not card.get("open_by_choice"):
            out.append("in the open and not yet chosen: keep it open by choice or move it to the vault")
        return out
