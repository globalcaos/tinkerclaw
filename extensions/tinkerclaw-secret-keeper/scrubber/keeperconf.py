"""The one configuration of the Secret Keeper's live parts (plan 4.6, 4.7, 4.8). Standard library only.

FOR: one place for the recipients file, the spool, the state folder and the switches, read by scrubberd.py, plumber.py,
     canary.py AND the gateway's ingest filter (src/ingest.ts reads the same file for `recipients` and `spool`).
DERIVED: 2026-11-28, turn 05 (go-live kit). Defaults follow keeper-bootstrap.sh (unit 1.4) and plan Appendix C.
CHANGE: the file is ~/.config/keeper/scrubber.json, or the path in $KEEPER_CONFIG. A key not in DEFAULTS is refused, so a
     typo cannot silently leave a switch at its default. A later move of the keeper to a board changes `recipients` and
     `spool` here, nothing else.

Switches per store class: "off" (not read), "report" (found and counted, nothing changed), "enforce" (adopt, verify,
redact). Databases are enforced only one by one: with databases = "enforce", a database is changed only when its path
is listed in `databases_enforce`; every other database stays in report mode.
"""
import fnmatch
import json
import os
import re

# turn 22: forensics = ~/.openclaw/forensic-sessions and forensic-dumps (one-line JSON per chat run), its own switch so
# the new scope soaks in report mode before it redacts
CLASSES = ("transcripts", "logs", "databases", "archives", "forensics")
MODES = ("off", "report", "enforce")
HOME = os.path.expanduser("~")


def _roots():
    cands = [".openclaw/agents/main/sessions", ".claude/projects", ".openclaw/forensic-sessions", ".openclaw/cc-forensics",
             ".openclaw/engram", ".openclaw/data", ".openclaw/memory", ".openclaw/logs", ".local/share/zen-mail",
             ".openclaw/ask-session", ".openclaw/tasks", ".openclaw/state", ".openclaw/forensic", ".openclaw/agents/main/trace.db",
             ".openclaw/forensic-dumps"]  # turn 20: per-run dumps of a chat (held a pasted key, 2026-11-29); last, so old cursors hold
    return ["~/" + c for c in cands]


DEFAULTS = {
    "recipients": "/etc/keeper/recipients.txt",
    "spool": "/var/lib/keeper/spool",
    "keeper_socket": "/run/keeper/keeper.sock",
    # the keeper's published probe results (service names and status codes only; turn 09)
    "keeper_liveness": "/run/keeper/liveness.json",
    "state_dir": "~/.local/state/keeper",
    "backups_dir": "~/.local/state/keeper/backups",
    "kill_switch": "~/.config/keeper/STOP",
    "max_seconds": 45,
    # turn 16 (sweep.py): the slice of each pass kept for the rotating sweep, and how long a file stays in the hot set
    # (stat-ed every pass) after its last change
    "sweep_seconds": 15,
    "hot_seconds": 86400,
    "wait_seconds": 300,
    "raw_check_limit_mb": 512,
    # turn 21: the longest line a pass loads (MB); a longer one is listed (state too_big) and counted by `scan-big`
    "max_line_mb": 16,
    # turn 23: in enforce, a forensic file written less than this long ago (scrubber clock) is not rewritten. A Tinker
    # chat writes its forensic file once per prompt and at the turn's end; between two dumps (538 gaps, the 15 largest
    # files of 2026-11-28/29): p10 110 s, p50 742 s, 72.7 % longer than 300 s. The owner may tune it.
    "forensics_quiet_seconds": 300,
    "max_archive_mb": 256,
    # forensics ships in report mode (turn 22): a config written before the class gets it; the owner flips it with
    # `scrubberd.py set-class forensics enforce` after the soak
    "classes": dict({c: "off" for c in CLASSES}, forensics="report"),
    "databases_enforce": [],
    "roots": _roots(),
    # plumber only: config and code, read for L2 tickets and never edited
    "config_roots": ["~/src", "~/.openclaw/workspace", "~/.config/systemd/user", "~/.bashrc", "~/.profile", "~/.bash_history",
                     "~/.zsh_history", "~/.npmrc", "~/.gitconfig", "~/.ssh/config", "~/.openclaw/openclaw.json", "~/.openclaw/.env"],
    "git_repos": ["~/.openclaw", "~/.openclaw/workspace"],
    # plumber only: a value holding this text is a made-up test key (the git gate's rule); counted, never ticketed
    "fake_marker": "FAKE",
    "never": [],
}

# Never read for redaction, whatever the roots say (turn 05 brief): credential files, the WhatsApp login store, anything
# under a .git folder, the vault and spool, and the keeper's own files (added at load time from the config).
NEVER = ["*/.git/*", "*/whatsmeow*", "*/credentials/*", "*/.env", "*.env", "*/.env.*", "*.key", "*.pem", "*/id_rsa*",
         "*/id_ed25519*", "*/auth-profiles*.json", "*/.ssh/*", "*/keeper-backups/*", "*-wal", "*-shm", "*-journal"]


class ConfigError(Exception):
    pass


def expand(p):
    return os.path.abspath(os.path.expanduser(p))


def config_path():
    return os.environ.get("KEEPER_CONFIG") or os.path.join(HOME, ".config", "keeper", "scrubber.json")


def load(path=None):
    """The merged configuration with every path expanded. A missing file means all classes off."""
    path = path or config_path()
    cfg = json.loads(json.dumps(DEFAULTS))
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            user = json.load(f)
        if not isinstance(user, dict):
            raise ConfigError("the config is not a JSON object")
        for k, v in user.items():
            if k.startswith("_"):
                continue  # comments
            if k not in DEFAULTS:
                raise ConfigError("unknown config key: %s" % k)
            if k == "classes":
                if not isinstance(v, dict):
                    raise ConfigError("classes must be an object")
                for c, m in v.items():
                    if c not in CLASSES or m not in MODES:
                        raise ConfigError("classes: %s must be one of %s" % (c, "|".join(MODES)))
                    cfg["classes"][c] = m
            else:
                cfg[k] = v
    for k in ("recipients", "spool", "state_dir", "backups_dir", "kill_switch", "keeper_socket", "keeper_liveness"):
        cfg[k] = expand(cfg[k])
    cfg["roots"] = [expand(r) for r in cfg["roots"]]
    cfg["config_roots"] = [expand(r) for r in cfg["config_roots"]]
    cfg["git_repos"] = [expand(r) for r in cfg["git_repos"]]
    cfg["databases_enforce"] = [expand(r) for r in cfg["databases_enforce"]]
    cfg["ledger"] = os.path.join(cfg["state_dir"], "ledger.tsv")
    cfg["state_file"] = os.path.join(cfg["state_dir"], "scrubber-state.json")  # the state until turn 28, imported once
    cfg["state_db"] = os.path.join(cfg["state_dir"], "scrubber-state.db")
    cfg["path"] = path
    return cfg


class Excluder:
    """excluded(cfg, path) for one config: the same answer for every path (test_sweep.py proves it on a corpus and on
    random paths), much cheaper. The walk's exclusion test was 11 s of CPU per pass over the 219,178 live paths
    (turn 16) and, as one expression of every pattern, still 3.2 s of a 4.6 s walk of 314,462 paths (turn 28).

    A pattern "*X*", "*X" or "*A*B" with plain X, A and B needs no expression: it is X somewhere in the path, X at its
    end, or B at its end with A before it. Whatever matches such a pattern against the file name matches it against the
    whole path too, because the name is the path's end. Every other pattern stays an expression, tried on both."""

    def __init__(self, cfg):
        self.own = [o.rstrip("/") for o in (cfg["spool"], cfg["state_dir"], cfg["backups_dir"])]
        self.inside, self.around, ends, rest = [], [], [], []
        for pat in (os.path.normcase(p) for p in NEVER + list(cfg.get("never") or [])):
            core = pat.strip("*")
            parts = core.split("*")
            if not pat.startswith("*") or "?" in core or "[" in core:
                rest.append(pat)
            elif len(parts) == 1 and pat.endswith("*"):
                self.inside.append(core)
            elif len(parts) == 1:
                ends.append(core)
            elif len(parts) == 2 and not pat.endswith("*"):
                self.around.append((parts[0], parts[1]))
            else:
                rest.append(pat)
        self.ends = tuple(ends)
        self.rx = re.compile("|".join("(?:%s)" % fnmatch.translate(p) for p in rest)) if rest else None

    def __call__(self, path):
        p = path
        if not p.startswith("/") or "//" in p or "/./" in p or "/../" in p or p.endswith(("/", "/.", "/..")):
            p = os.path.abspath(p)  # only these change under abspath; it costs ~3 us a path, 0.7 s a live sweep
        for own in self.own:
            if p == own or p.startswith(own + "/"):
                return True
        p = os.path.normcase(p)
        if p.endswith(self.ends):
            return True
        for x in self.inside:
            if x in p:
                return True
        for a, b in self.around:
            if p.endswith(b) and a in p[:-len(b)]:
                return True
        return self.rx is not None and bool(self.rx.match(p) or self.rx.match(os.path.basename(p)))


def excluded(cfg, path):
    """True for a path the scrubber and the plumber must never change."""
    p = os.path.abspath(path)
    for own in (cfg["spool"], cfg["state_dir"], cfg["backups_dir"]):
        if p == own or p.startswith(own.rstrip("/") + "/"):
            return True
    for pat in NEVER + list(cfg.get("never") or []):
        if fnmatch.fnmatch(p, pat) or fnmatch.fnmatch(os.path.basename(p), pat):
            return True
    return False
