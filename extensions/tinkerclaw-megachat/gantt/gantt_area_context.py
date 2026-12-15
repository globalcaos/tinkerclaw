#!/usr/bin/env python3
"""Context events of the area's chats, read from the existing events database (read-only).

Contract: lane B's context-contract.md (2026-12-13). Two row kinds, never merged and never inferred
from a token drop: `compaction.run` (a finished compaction) and `context.evict` (the embedded pruner
replaced old tool results). A chat is joined by `session_hash` = first 16 hex of
HMAC-SHA256(salt, session key). Only the figures below leave this module, through an allowlist: no
ids, hashes, labels, paths or text. A missing figure stays None (unknown), never 0.
"""
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import sqlite3

NAMES = ('compaction.run', 'context.evict')
# Reason vocabulary (contract: fields.reason for CLI compactions, else fields.trigger; evict: cache-cold).
REASONS = frozenset(('auto', 'manual', 'cli-internal', 'pi-auto', 'queued', 'overflow', 'timeout', 'evict',
                     'preemptive', 'cache-cold'))
COLUMNS = 'id,ts_ms,name,session_hash,label,n1,n2,n3,n4,fields'
SCHEMA = 'CREATE TABLE IF NOT EXISTS context_lanes(lane TEXT PRIMARY KEY, hash TEXT)'
# Item shape. A change re-reads every lane's rows once; records upsert by source row, so no duplicates.
# 2: compaction scopes (lane B 211dc2e24252), freed null on compactions, removed.injectedTokens.
SHAPE = '2'


def session_hash(salt, key):
    return hmac.new(salt, key.encode(), hashlib.sha256).hexdigest()[:16]


def figure(value):
    """A recorded non-negative number, else None (unknown)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        return None
    return int(value) if float(value).is_integer() else value


def estimated(fields):
    return True if fields.get('provenance') == 'estimated' else False if fields.get('provenance') == 'exact' else None


def event(name, at, label, n1, n2, n3, n4, fields):
    """One contract row → one chart event, or None when it is not a finished context change."""
    try:
        fields = json.loads(fields) if fields else {}
    except ValueError:
        fields = {}
    if not isinstance(fields, dict):
        fields = {}
    recoverable = True if fields.get('recoverable') == 'transcript' else None
    if name == 'compaction.run':
        if label != 'completed':
            return None  # An incomplete compaction did not change the context.
        reason = fields.get('reason') if fields.get('reason') in ('auto', 'manual') else fields.get('trigger')
        kept = {'systemTokens': figure(fields.get('kept_system'))}
        removed = {'toolResults': figure(fields.get('shed_tool_result_count')),
                   'toolResultTokens': figure(fields.get('shed_tool_results')),
                   'conversationTokens': figure(fields.get('shed_conversation')),
                   'injectedTokens': figure(fields.get('shed_injected'))}
        # The CLI's before counts the whole prompt, its after only messages: before minus after is not freed.
        # Other executors do not name their scope, so theirs stays unknown too.
        cli = fields.get('trigger') == 'cli-internal'
        return {'at': at, 'action': 'compaction', 'reason': reason if isinstance(reason, str) and reason in REASONS else None,
                'before': figure(n1), 'after': figure(n2), 'beforeScope': 'prompt' if cli else None,
                'afterScope': 'messages' if cli else None, 'freed': None, 'unit': 'tokens', 'estimated': estimated(fields),
                'kept': {k: v for k, v in kept.items() if v is not None},
                'removed': {k: v for k, v in removed.items() if v is not None},
                'recoverable': recoverable}
    if name == 'context.evict' and label == 'tool-evict':
        removed = {'toolResults': figure(n1), 'trimmed': figure(fields.get('trimmed')),
                   'cleared': figure(fields.get('cleared')), 'tokens': figure(n2)}
        reason = fields.get('reason')
        return {'at': at, 'action': 'eviction', 'reason': reason if isinstance(reason, str) and reason in REASONS else None,
                'before': figure(n3), 'after': figure(n4), 'beforeScope': 'messages', 'afterScope': 'messages',
                'freed': figure(n2), 'unit': 'tokens', 'estimated': estimated(fields),
                'kept': {}, 'removed': {k: v for k, v in removed.items() if v is not None},
                'recoverable': recoverable}
    return None


def read(db, lanes, events_path, salt_path, put):
    """Store new context events of `lanes` (session keys) as 'context' records; return the changed lanes.

    Known lanes read only rows above the saved high id; a lane seen for the first time is backfilled once
    through the session index. An absent or unreadable source changes nothing."""
    try:
        salt = Path(salt_path).read_bytes()
        source = sqlite3.connect(Path(events_path).resolve().as_uri() + '?mode=ro', uri=True)
    except (OSError, sqlite3.Error):
        return set(), 0
    db.execute(SCHEMA)
    hashes = {session_hash(salt, key): key for key in lanes}
    shape = (db.execute("SELECT value FROM settings WHERE key='context_shape'").fetchone() or [None])[0]
    if shape != SHAPE:  # Old shape: every lane, now or when it next appears, is backfilled once and rewritten in place.
        db.execute('DELETE FROM context_lanes')
    known = dict(db.execute('SELECT lane, hash FROM context_lanes').fetchall())
    high = int((db.execute("SELECT value FROM settings WHERE key='context_high'").fetchone() or [0])[0])
    changed, count = set(), 0
    marks = ','.join('?' * len(NAMES))

    def store(rows, skip=()):
        nonlocal count
        for rid, at, name, digest, label, n1, n2, n3, n4, fields in rows:
            key = hashes.get(digest)
            if key in skip:
                continue
            item = key and isinstance(at, int) and event(name, at, label, n1, n2, n3, n4, fields)
            if not item:
                continue
            count += 1
            # Source identity: the row id with its time, so a reused id never merges two events.
            if put(db, ['context', key, None, f'{rid}:{at}', at, item]):
                changed.add(key)

    try:
        with source:
            top = source.execute('SELECT MAX(id) FROM events').fetchone()[0] or 0
            fresh = set()
            for digest, key in hashes.items():
                if known.get(key) != digest:
                    fresh.add(key)
                    store(source.execute(f'SELECT {COLUMNS} FROM events WHERE session_hash=? AND name IN ({marks}) '
                                         'AND id<=?', (digest, *NAMES, top)))
                    db.execute('INSERT OR REPLACE INTO context_lanes VALUES (?,?)', (key, digest))
            if hashes and top > high:
                for name in NAMES:
                    store(source.execute(f'SELECT {COLUMNS} FROM events WHERE name=? AND id>? AND id<=?',
                                         (name, high, top)), fresh)
    except sqlite3.Error:
        return changed, count
    finally:
        source.close()
    db.execute("INSERT OR REPLACE INTO settings VALUES ('context_high', ?)", (str(max(high, top)),))
    db.execute("INSERT OR REPLACE INTO settings VALUES ('context_shape', ?)", (SHAPE,))
    return changed, count


def default_paths():
    folder = Path(os.path.expanduser('~/.openclaw/logs'))
    return folder / 'events.sqlite', folder / 'events.salt'
