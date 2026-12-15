#!/usr/bin/env python3
"""One off-gateway update. Run from a private scheduled service, not an HTTP handler.

Inputs are an owner membership manifest (or `--live`, which builds it from the desk state on
every pass), optional recorded lineage/boards, the timing DB and an optional domain map. Without
saved offsets, the first pass reads every member file once; later passes seek directly to saved
byte positions. Besides prompts and replies it records CUES, each one proved by a recorded result:
a git commit line, a merge line, a finished rebuild, a document written, a picture published.
Claude worker logs are skimmed: only lines that can hold such a call or its result are parsed.
"""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import time

from gantt_area_feed import lane, snapshots
from gantt_area_burn import burn_lanes
from gantt_area_context import default_paths, read as context_read
from gantt_area_plans import board_plans
from gantt_area_strands import LongJobs


SCHEMA = """
CREATE TABLE IF NOT EXISTS records(lane TEXT, kind TEXT, id TEXT, body TEXT,
                                  PRIMARY KEY(lane, kind, id));
CREATE TABLE IF NOT EXISTS offsets(lane TEXT, path TEXT, device INTEGER, inode INTEGER,
                                  position INTEGER, PRIMARY KEY(lane, path));
CREATE TABLE IF NOT EXISTS timing(lane TEXT PRIMARY KEY, high INTEGER, incomplete TEXT);
CREATE TABLE IF NOT EXISTS projections(lane TEXT PRIMARY KEY, body TEXT, metadata TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS calls(lane TEXT, id TEXT, body TEXT, PRIMARY KEY(lane, id));
"""
TIMING_COLUMNS = 'id,run_id,turn,timestamp_ms,duration_ms,stop_reason,model,route'
AREA_ID = re.compile(r'[a-z0-9][a-z0-9-]{0,63}')
# Version 5: lanes carry `contextEvents` (gantt_area_context.py); older cached lanes are projected again.
PROJECTION_VERSION = '5'
# Bumped when a chat transcript row gains a field: the chat transcripts (not the Claude logs) are read again
# from the start once, so old replies get it too. Version 2: reply rows carry their report-title candidates.
MESSAGES_VERSION = '2'

# ---- prompts -------------------------------------------------------------------------------
STAMP = re.compile(r'\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d\d-\d\d \d\d:\d\d[^\]]*\]\s*')
MARKER = re.compile(r'^⟦AGENT:([^⟧]*)⟧\s*')
VERBATIM = re.compile(r'the architect, verbatim[^:]*:\s*["“]([^"”]+)["”]')


def words(text, limit):
    text = ' '.join((text or '').split())
    parts = text.split(' ')
    return ' '.join(parts[:limit]) + (' …' if len(parts) > limit else '')


def text_of(message):
    content = message.get('content')
    if isinstance(content, list):
        content = '\n'.join(b['text'] for b in content if isinstance(b, dict)
                            and b.get('type') == 'text' and isinstance(b.get('text'), str))
    return content if isinstance(content, str) else ''


def prompt(text, area_names):
    """(ask line, origin) from a recorded prompt, wrappers removed."""
    stamps = list(STAMP.finditer(text))
    if not stamps:
        if 'A completed subagent task' in text or 'UNTRUSTED_CHILD_RESULT' in text:
            return 'A sub-agent reported its result', 'agent'
        return None, 'system'
    body = text[stamps[-1].end():].strip()
    if body.startswith('[System]'):
        return words(body[len('[System]'):].split('\n')[0], 30), 'system'
    marker = MARKER.match(body)
    if not marker:
        return words(body.split('\n\n')[0], 30), 'owner'
    who, body = marker.group(1).strip(), body[marker.end():].strip()
    if quote := VERBATIM.search(body):
        return words(quote.group(1), 30), 'butler'
    if any(name and name in who for name in area_names):
        return words(body.split('\n')[0], 30), 'butler'
    if 'Longjob' in who or 'Background' in who:
        return words(f'{who}: {body.splitlines()[0] if body else ""}', 30), 'system'
    if body.startswith('turn finished'):
        task = re.search(r'⟦TASK⟧\s*(.+)', body)
        return words(f'{who} finished' + (f': {task.group(1)}' if task else ''), 30), 'agent'
    return words(f'{who}: {body.splitlines()[0] if body else ""}', 30), 'agent'


# ---- summaries -----------------------------------------------------------------------------
JARVIS = re.compile(r'(?m)^\*\*(?:Jarvis|Goku):\*\*\s*\*([^*\n]+)\*')
CARD = re.compile(r'<(?:h[1-4]|strong)\b[^>]*>\s*([^<>\n]+?)\s*</(?:h[1-4]|strong)>')


def summary(message):
    """What a reply says was done: the spoken line, else the card title. Narration gets None."""
    content = text_of(message)
    if not content:
        return None
    for pattern in (JARVIS, CARD):
        if match := pattern.search(content):
            line = re.sub(r',? (?:sir|my Lord)(?=[.,;!?]|$)', '', match.group(1)).strip()
            return words(line, 30)
    blocks = message.get('content') if isinstance(message.get('content'), list) else []
    if message.get('stopReason') not in ('stop', 'end_turn') or any(
            isinstance(b, dict) and b.get('type') == 'toolCall' for b in blocks):
        return None
    # A final reply without a spoken line: its first prose sentence, never a sentinel or an error stub.
    for para in re.split(r'\n\s*\n', content):
        para = para.strip()
        if not para or para.startswith(('```', '<', '|', '>', '#', '[assistant turn', '__ERR', 'MEDIA:')) \
                or re.fullmatch(r'[A-Z_]{4,}', para):
            continue
        para = re.sub(r'[*_`]|\[([^\]]*)\]\([^)]*\)', lambda m: m.group(1) or '', para)
        sentence = re.split(r'(?<=[.!?])\s', ' '.join(para.split()), maxsplit=1)[0]
        return words(sentence, 30)
    return None


# ---- report titles -------------------------------------------------------------------------
# The page's report title (lib/pending-decisions.mjs titleOf): the first line of the answer's last `points`
# block, else its first heading, else its first plain line outside the fences. One reply keeps its three
# candidates; the feed joins the replies of a report (gantt_area_feed.report_title).
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})(.*)$')
FENCE_END = re.compile(r'^ {0,3}(`{3,}|~{3,})\s*$')


def title_parts(text):
    outside, points, fence = [], None, None
    for line in (text or '').split('\n'):
        if fence:
            close = FENCE_END.match(line)
            if close and close.group(1)[0] == fence[0][0] and len(close.group(1)) >= len(fence[0]):
                first = next((l for l in fence[2] if l.strip()), None) if fence[1] == 'points' else None
                if first:
                    points = re.sub(r'\s*\[(n-[A-Za-z0-9_.:-]{1,80})\]\s*$', '', first)
                fence = None
            else:
                fence[2].append(line)
            continue
        start = FENCE.match(line)
        if start and not (start.group(1)[0] == '`' and '`' in start.group(2)):
            fence = (start.group(1), start.group(2).strip(), [])
            continue
        outside.append(line)
    heading = next((re.sub(r'\s#+\s*$', '', l) for l in outside if re.match(r'^ {0,3}#{1,6}\s+\S', l)), None)
    first = next((l for l in outside if l.strip() and not re.fullmatch(r'[-*_=|]{3,}', l.strip())), None)
    return [points, heading, first] if points or heading or first else None


# ---- cues ----------------------------------------------------------------------------------
PICTURE = re.compile(r'(?:!\[([^\]]*)\]\()?(/tinker/diagrams/[\w.\-]+?\.(?:png|jpe?g|webp|gif|svg))')
COMMIT = re.compile(r'(?m)^\[([^\]\s]+)(?: \([^)]*\))? ([0-9a-f]{7,40})\] (.+)$')
MERGED = re.compile(r'merged into develop: ([0-9a-f]{7,40}) \(([^)]+)\)')
GIT_MERGE = re.compile(r'git (?:-C \S+ )?merge (?:(?:--no-ff|--no-edit|--ff-only|-m (?:"[^"]*"|\'[^\']*\'))\s+)*([\w./-]+)')
REBUILT = re.compile(r'✅ (frontend|full|be|fe)\w* rebuild done|✅ Live on screen')
REBUILD_RUN = re.compile(r'tinker_rebuild\.py\S*\s+(full|frontend|be|fe)\b|rebuild-and-restart\.sh')
COMMIT_MSG = re.compile(r'git (?:-C \S+ )?commit\b[^\n]*?-m\s+(?:"\$\(cat <<\'?EOF\'?\s*\n([^\n]+)|"([^"]+)"|\'([^\']+)\')')
RESULT_ID = re.compile(rb'"tool_use_id":\s*"([^"]+)"')
DOC_EXT = ('.pdf', '.docx', '.pptx', '.xlsx', '.odt')
DOC_FOLDER = str(Path.home() / 'Documents') + '/'
INTERESTING = (b'git commit', b'commit -', b'merge', b'rebuild', b'"Write"', b'"write"')


def interesting(name, args):
    if not isinstance(args, dict):
        return False
    if name in ('Write', 'write'):
        path = str(args.get('file_path') or args.get('path') or '')
        return path.lower().endswith(DOC_EXT) or (path.startswith(DOC_FOLDER) and path.endswith(('.md', '.html')))
    command = str(args.get('command') or '')
    return 'commit' in command or 'merge' in command or 'rebuild' in command


def cues_from(call_id, name, args, result, error, at):
    """Cues proved by one call and its recorded result."""
    if error or at is None:
        return []
    out = []
    if name in ('Write', 'write'):
        path = str(args.get('file_path') or args.get('path') or '')
        out.append(('document', f'Wrote {Path(path).name}', None, None))
    command = str(args.get('command') or '')
    if 'commit' in command:
        found = COMMIT.findall(result)
        for branch, sha, msg in found:
            out.append(('commit', words(msg, 14), sha[:12], branch))
        msg = COMMIT_MSG.search(command)
        if not found and msg and 'nothing to commit' not in result and 'nothing added to commit' not in result:
            # `git commit -q` prints nothing: the call succeeded (no error), so the commit was made.
            out.append(('commit', words(next(g for g in msg.groups() if g), 14), None, None))
    for sha, branch in MERGED.findall(result):
        out.append(('merge', f'Merged {branch} into develop', sha[:12], None))
    if not MERGED.search(result) and 'git merge' in command and re.search(r'Merge made by|^Fast-forward', result, re.M):
        branch = (GIT_MERGE.search(command) or [None, 'a branch'])[1]
        out.append(('merge', f'Merged {branch}', None, None))
    if REBUILD_RUN.search(command) and REBUILT.search(result):
        kind = 'Full rebuild and restart' if re.search(r'✅ (?:full|be)', result) else 'Page rebuilt'
        out.append(('deploy', f'{kind}: live', None, None))
    rows, seen = [], set()
    for kind, label, ref, extra in out:
        if (kind, ref, label) in seen:
            continue
        seen.add((kind, ref, label))
        rows.append(['cue', None, None, f'{call_id}:{kind}:{ref or label}', at, kind, label, ref, extra])
    return rows


def pictures_from(message_id, text, at):
    rows, seen = [], set()
    for alt, url in PICTURE.findall(text or ''):
        base = re.sub(r'-chat(?=\.\w+$)', '', url)
        if base in seen:
            continue
        seen.add(base)
        title = (alt or Path(base).stem.replace('-', ' ')).strip()
        rows.append(['cue', None, None, f'{message_id}:picture:{base}', at, 'picture', words(title, 12), None, url])
    return rows


def millis_iso(value):
    from datetime import datetime
    if isinstance(value, (int, float)):
        return int(value)
    try:
        return int(datetime.fromisoformat(str(value).replace('Z', '+00:00')).timestamp() * 1000)
    except ValueError:
        return None


def result_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(b.get('text', '') for b in content if isinstance(b, dict) and isinstance(b.get('text'), str))
    return ''


# ---- storage -------------------------------------------------------------------------------
def put(db, row):
    kind, key = row[:2]
    if kind == 'message':
        if not row[4] or not row[3]:
            return
        identity = json.dumps(row[3:6])
    elif kind == 'anatomy':
        identity = str(row[2])
    elif kind in ('cue', 'context'):
        identity = row[3]
    else:
        return
    row = list(row)
    if kind == 'message':
        row[2] = None  # The source path is not a chart field.
    return db.execute('INSERT INTO records VALUES (?,?,?,?) ON CONFLICT(lane,kind,id) '
                      'DO UPDATE SET body=excluded.body WHERE body<>excluded.body',
                      (key, kind, identity, json.dumps(row, separators=(',', ':')))).rowcount


def remember_call(db, key, call_id, name, args, at):
    db.execute('INSERT OR REPLACE INTO calls VALUES (?,?,?)',
               (key, call_id, json.dumps([name, args, at], separators=(',', ':'))))


def settle_call(db, key, call_id, result, error, at):
    saved = db.execute('SELECT body FROM calls WHERE lane=? AND id=?', (key, call_id)).fetchone()
    if not saved:
        return False
    name, args, called_at = json.loads(saved[0])
    db.execute('DELETE FROM calls WHERE lane=? AND id=?', (key, call_id))
    changed = False
    for row in cues_from(call_id, name, args, result, error, at or called_at):
        row[1] = key
        changed |= bool(put(db, row))
    return changed


def scan(db, key, path, handle, prefilter=None):
    """Read new complete lines of one file from its saved offset; `handle` gets each parsed entry."""
    saved = db.execute('SELECT device,inode,position FROM offsets WHERE lane=? AND path=?',
                       (key, path)).fetchone()
    try:
        stream = open(path, 'rb')
    except FileNotFoundError:
        return 0, False
    with stream:
        stat = os.fstat(stream.fileno())
        device, inode = stat.st_dev, stat.st_ino
        # When a session file is renamed to an archive name, follow its inode rather than replay it.
        if not saved or saved[:2] != (device, inode):
            saved = db.execute('SELECT device,inode,position FROM offsets WHERE lane=? AND device=? '
                               'AND inode=? ORDER BY position DESC LIMIT 1', (key, device, inode)).fetchone()
        start = saved[2] if saved and saved[2] <= stat.st_size else 0
        if start == stat.st_size:
            return 0, False
        stream.seek(start)
        position, changed = start, False
        while position < stat.st_size:
            raw = stream.readline(stat.st_size - position)
            if not raw.endswith(b'\n'):
                break  # Writer has not completed this record; do not checkpoint the partial line.
            position += len(raw)
            if prefilter and not prefilter(raw):
                continue
            try:
                entry = json.loads(raw)
            except (ValueError, UnicodeError):
                continue
            if isinstance(entry, dict):
                changed |= bool(handle(entry))
        db.execute('INSERT OR REPLACE INTO offsets VALUES (?,?,?,?,?)', (key, path, device, inode, position))
        return position - start, changed


def follow(db, key, path, area_names):
    """A chat transcript: prompts, replies, pictures, and the tool calls of non-Claude turns."""
    def handle(entry):
        if entry.get('type') != 'message' or not isinstance(entry.get('message'), dict):
            return False
        message = entry['message']
        role = message.get('role')
        at = millis_iso(entry.get('timestamp'))
        changed = False
        if role == 'user':
            text = text_of(message)
            ask, origin = prompt(text, area_names)
            sender = re.search(r'⟦FROM⟧\s*(agent:[\w:.-]+)', text)
            changed |= bool(put(db, ['message', key, None, entry.get('id'), entry.get('timestamp'), role,
                                     None, None, None, ask, origin, sender and sender.group(1)]))
            job = re.search(r'⟦AGENT:⏳ Longjob · ([^⟧]+)⟧\s*✅', text)
            if job and re.search(r'deploy|rebuild|go-?live', job.group(1), re.I):
                changed |= bool(put(db, ['cue', key, None, f"{entry.get('id')}:deploy", at, 'deploy',
                                         f'Deploy job finished: {job.group(1).strip()}', None, None]))
        elif role == 'assistant':
            changed |= bool(put(db, ['message', key, None, entry.get('id'), entry.get('timestamp'), role,
                                     message.get('model'), message.get('stopReason'), summary(message),
                                     title_parts(text_of(message))]))
            for row in pictures_from(entry.get('id'), text_of(message), at):
                row[1] = key
                changed |= bool(put(db, row))
            for block in message.get('content') or []:
                if isinstance(block, dict) and block.get('type') == 'toolCall' and \
                        interesting(block.get('name'), block.get('arguments')):
                    remember_call(db, key, block.get('id'), block.get('name'), block.get('arguments'), at)
        elif role == 'toolResult' and message.get('toolCallId'):
            changed |= settle_call(db, key, message['toolCallId'], result_text(message.get('content')),
                                   bool(message.get('isError')), millis_iso(message.get('timestamp')) or at)
        return changed
    return scan(db, key, path, handle)


def follow_cc(db, key, path):
    """A Claude Code worker log: only tool calls of interest and their results."""
    pending = {row[0].encode() for row in db.execute('SELECT id FROM calls WHERE lane=?', (key,))}

    def prefilter(raw):
        if b'"tool_use"' in raw and any(word in raw for word in INTERESTING):
            return True
        return b'"tool_result"' in raw and any(i in pending for i in RESULT_ID.findall(raw))

    def handle(entry):
        message = entry.get('message')
        if not isinstance(message, dict) or not isinstance(message.get('content'), list):
            return False
        at = millis_iso(entry.get('timestamp'))
        changed = False
        for block in message['content']:
            if not isinstance(block, dict):
                continue
            if block.get('type') == 'tool_use' and interesting(block.get('name'), block.get('input')):
                remember_call(db, key, block.get('id'), block.get('name'), block.get('input'), at)
                pending.add(str(block.get('id')).encode())
            elif block.get('type') == 'tool_result' and block.get('tool_use_id'):
                changed |= settle_call(db, key, block['tool_use_id'], result_text(block.get('content')),
                                       bool(block.get('is_error')), at)
        return changed
    return scan(db, key, path, handle, prefilter)


def timings(db, source, key):
    old = db.execute('SELECT high,incomplete FROM timing WHERE lane=?', (key,)).fetchone()
    high, waiting = (old[0], set(json.loads(old[1]))) if old else (0, set())
    rows = source.execute(f'SELECT {TIMING_COLUMNS} FROM anatomy_events WHERE session_key=? AND id>? ORDER BY id',
                          (key, high))
    count = 0
    for row in rows:
        high = row[0]
        if row[4] is None:
            waiting.add(high)
        put(db, ['anatomy', key, *row])
        count += 1
    for row_id in tuple(waiting):
        row = source.execute(f'SELECT {TIMING_COLUMNS} FROM anatomy_events WHERE session_key=? AND id=?',
                             (key, row_id)).fetchone()
        if row and row[4] is not None:
            put(db, ['anatomy', key, *row])
            count += 1
        if not row or row[4] is not None:
            waiting.remove(row_id)
    db.execute('INSERT OR REPLACE INTO timing VALUES (?,?,?)', (key, high, json.dumps(sorted(waiting))))
    return count


def load_domains(folder, area_id):
    if not folder:
        return None
    try:
        return json.loads((folder / f'{area_id}.json').read_text())
    except (OSError, ValueError):
        return None


def update(args):
    os.umask(0o077)
    if getattr(args, 'live', False):
        from gantt_area_members import membership
        areas = membership()
    else:
        areas = json.loads(args.membership.read_text())
    if not areas or not all(AREA_ID.fullmatch(key) and item['root'] in item['members'] for key, item in areas.items()):
        raise ValueError('Invalid owner area membership')
    keys = [key for area in areas.values() for key in area['members']]
    if len(set(keys)) != len(keys):
        raise ValueError('A lane must belong to exactly one owner area')
    area_names = [area['name'] for area in areas.values()]
    lineage = json.loads(args.recovered.read_text()) if args.recovered else {}
    args.cache.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    args.out.mkdir(mode=0o700, parents=True, exist_ok=True)
    for path in (args.cache.parent, args.out):
        if path.is_symlink() or path.stat().st_mode & 0o077:
            raise PermissionError('Use private 0700 directories for cache and output')
    with closing(sqlite3.connect(args.cache)) as db, closing(sqlite3.connect(
        args.anatomy.resolve().as_uri() + '?mode=ro', uri=True,
    )) as source:
        db.executescript(SCHEMA)
        with db:
            db.execute('BEGIN IMMEDIATE')
            changed_lanes = set()
            bytes_read, rows_read = 0, 0
            if (db.execute("SELECT value FROM settings WHERE key='messages'").fetchone() or [None])[0] != MESSAGES_VERSION:
                for area in areas.values():
                    for key, member in area['members'].items():
                        keep = member.get('ccPaths', [])
                        db.execute(f"DELETE FROM offsets WHERE lane=? AND path NOT IN ({','.join('?' * len(keep))})",
                                   (key, *keep))
                db.execute("INSERT OR REPLACE INTO settings VALUES ('messages', ?)", (MESSAGES_VERSION,))
            for area in areas.values():
                for key, member in area['members'].items():
                    for path in member.get('paths', []):
                        read, changed = follow(db, key, path, area_names)
                        bytes_read += read
                        if changed:
                            changed_lanes.add(key)
                    for path in member.get('ccPaths', []):
                        read, changed = follow_cc(db, key, path)
                        bytes_read += read
                        if changed:
                            changed_lanes.add(key)
                    read = timings(db, source, key)
                    rows_read += read
                    if read:
                        changed_lanes.add(key)
            if events := getattr(args, 'events', None) or (getattr(args, 'live', False) and default_paths()[0]):
                salt = getattr(args, 'salt', None) or default_paths()[1]
                changed, found = context_read(db, keys, events, salt, put)
                changed_lanes |= changed
                print(f'Context events: {found} read, {len(changed)} lanes changed', flush=True)
            now = time.time_ns() // 1_000_000

            def project(key, info, root, domains):
                metadata = json.dumps([PROJECTION_VERSION, root, info.get('parent'), info.get('title'),
                                       info.get('state'), domains and domains.get('version')])
                saved = db.execute('SELECT body,metadata FROM projections WHERE lane=?', (key,)).fetchone()
                running = saved and '"end":null' in saved[0]
                if key not in changed_lanes and saved and saved[1] == metadata and not running:
                    return json.loads(saved[0])
                rows = (json.loads(body) for (body,) in db.execute('SELECT body FROM records WHERE lane=?', (key,)))
                projected = lane(key, info, root, rows, domains, now)
                db.execute('INSERT OR REPLACE INTO projections VALUES (?,?,?)', (key, json.dumps(projected), metadata))
                return projected

            # Remove only this publisher's retired area files, not unrelated data.
            previous = db.execute("SELECT value FROM settings WHERE key='areas'").fetchone()
            if previous:
                for area_id in set(json.loads(previous[0])) - areas.keys():
                    for preset in ('all', 'today', '3d', 'week'):
                        folder = args.out / area_id
                        if not folder.is_symlink():
                            (folder / f'{preset}.json').unlink(missing_ok=True)
            db.execute("INSERT OR REPLACE INTO settings VALUES ('areas', ?)", (json.dumps(list(areas)),))
            burn = burn_lanes(areas.keys()) if getattr(args, 'burn', False) else {}
            longjobs = LongJobs(args.longjobs, now) if getattr(args, 'longjobs', None) else None
            for area_id, area in areas.items():
                plans, coverage = board_plans(args.boards, area['members']) if args.boards else ({}, None)
                snapshots(area_id, area, None, args.out, now, plans, coverage, lineage, project,
                          load_domains(getattr(args, 'domains', None), area_id), burn.get(area_id, ()), longjobs)
    print(f'Incremental: {bytes_read} transcript bytes, {rows_read} timing rows', flush=True)
    return bytes_read, rows_read


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('membership', 'anatomy', 'cache', 'out', 'seed', 'recovered', 'boards', 'domains', 'longjobs',
                 'events', 'salt'):
        parser.add_argument('--' + name, type=Path, required=name in ('anatomy', 'cache', 'out'))
    parser.add_argument('--live', action='store_true', help='build the membership from the desk state')
    parser.add_argument('--burn', action='store_true', help='add the ready burn-queue jobs as planned items')
    args = parser.parse_args()
    if not args.live and not args.membership:
        parser.error('--membership or --live is required')
    update(args)


if __name__ == '__main__':
    main()
