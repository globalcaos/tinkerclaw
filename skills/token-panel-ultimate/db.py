"""
Budget Collector - SQLite Database Schema

Stores usage data from multiple AI providers:
- Anthropic (Claude)
- Manus AI
- Google Gemini

What is stored is COUNTS AND IDENTIFIERS: provider, model, token totals, cost, credit
totals, opaque task ids, statuses and timestamps. No prompt text, no message content and
no task titles are written here — see _migrate() for the erasure of the one column that
used to hold prompt fragments.

The database file and its directory are created owner-only (0700 / 0600) rather than
inheriting whatever umask the shell or systemd unit happened to have, and a symlink at
either path is refused rather than written through — see secure_db_path().
"""

import os
import sqlite3
from pathlib import Path
from datetime import datetime
from typing import Optional

DEFAULT_DB_PATH = Path.home() / ".openclaw" / "data" / "budget.db"


def secure_db_path(path: Path) -> Path:
    """Make `path` safe to open as the budget database, or refuse.

    A symlink here is not a convenience, it is a redirect: the old code called
    `path.exists()`, which FOLLOWS symlinks, so a *dangling* symlink at budget.db
    reported "missing" and the subsequent O_CREAT wrote straight through it to
    whatever it pointed at. And when the link resolved, the symlink branch only
    skipped the chmod — sqlite still opened and wrote through the link.

    So: refuse a symlinked database or parent outright, create with
    O_CREAT|O_EXCL|O_NOFOLLOW (which cannot follow a link even if one is planted
    between the check and the open), and fchmod an existing file through its own
    descriptor rather than by name.
    """
    parent = path.parent
    if parent.is_symlink():
        raise RuntimeError(
            f"refusing to use {parent}: it is a symlink. The budget database "
            f"directory must be a real directory you own."
        )
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not parent.is_symlink():
        os.chmod(parent, 0o700)

    if path.is_symlink():
        raise RuntimeError(
            f"refusing to open {path}: it is a symlink. Delete it, or point "
            f"BUDGET_DB_PATH at a real file — writing through a link would let "
            f"anything that can create it choose what this process overwrites."
        )

    # Create the file ourselves so it cannot be born group/world readable; sqlite3
    # would otherwise apply the ambient umask. This file reports what you spend.
    try:
        os.close(os.open(str(path), os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600))
    except FileExistsError:
        fd = os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW)
        try:
            os.fchmod(fd, 0o600)
        finally:
            os.close(fd)
    return path


def get_connection(db_path: Optional[Path] = None) -> sqlite3.Connection:
    """Get a database connection, creating tables if needed."""
    path = secure_db_path(db_path or DEFAULT_DB_PATH)

    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    _init_schema(conn)
    _migrate(conn)
    return conn


def _init_schema(conn: sqlite3.Connection):
    """Initialize database schema."""
    conn.executescript("""
        -- Provider usage records (tokens, costs)
        CREATE TABLE IF NOT EXISTS usage_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            provider TEXT NOT NULL,           -- 'anthropic', 'gemini', 'openai'
            model TEXT,                       -- 'claude-opus-4', 'gemini-2.5-pro', etc.
            session_key TEXT,                 -- OpenClaw session identifier
            input_tokens INTEGER DEFAULT 0,
            output_tokens INTEGER DEFAULT 0,
            cache_read_tokens INTEGER DEFAULT 0,
            cache_write_tokens INTEGER DEFAULT 0,
            cost_usd REAL DEFAULT 0,
            recorded_at TEXT NOT NULL,        -- ISO timestamp
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        
        CREATE INDEX IF NOT EXISTS idx_usage_provider ON usage_records(provider);
        CREATE INDEX IF NOT EXISTS idx_usage_recorded ON usage_records(recorded_at);
        CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_records(session_key);
        
        -- Manus task records (credit-based)
        CREATE TABLE IF NOT EXISTS manus_tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT UNIQUE NOT NULL,
            credits_used INTEGER NOT NULL,
            status TEXT,                      -- 'completed', 'error', 'running'
            started_at TEXT,
            completed_at TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        
        CREATE INDEX IF NOT EXISTS idx_manus_task ON manus_tasks(task_id);
        CREATE INDEX IF NOT EXISTS idx_manus_completed ON manus_tasks(completed_at);
        
        -- Budget configuration
        CREATE TABLE IF NOT EXISTS budgets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            provider TEXT UNIQUE NOT NULL,
            monthly_limit REAL,               -- USD for tokens, credits for Manus
            alert_threshold REAL DEFAULT 0.8, -- Alert at 80%
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        
        -- Daily aggregates (for fast dashboard queries)
        CREATE TABLE IF NOT EXISTS daily_summary (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,               -- YYYY-MM-DD
            provider TEXT NOT NULL,
            total_input_tokens INTEGER DEFAULT 0,
            total_output_tokens INTEGER DEFAULT 0,
            total_cost_usd REAL DEFAULT 0,
            total_credits INTEGER DEFAULT 0,  -- For Manus
            request_count INTEGER DEFAULT 0,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(date, provider)
        );
        
        CREATE INDEX IF NOT EXISTS idx_daily_date ON daily_summary(date);
    """)
    conn.commit()


def _migrate(conn: sqlite3.Connection):
    """Erase prompt-derived content left behind by earlier versions.

    manus_tasks.description used to hold the first 200 characters of the task prompt.
    New installs never create the column; installs that already have it get the values
    blanked here. Nothing writes to it again, so it stays empty. Runs on every connect
    and is a no-op once clean.
    """
    cols = [r[1] for r in conn.execute("PRAGMA table_info(manus_tasks)").fetchall()]
    if "description" not in cols:
        return
    n = conn.execute(
        "UPDATE manus_tasks SET description = NULL WHERE description IS NOT NULL"
    ).rowcount
    conn.commit()
    if n:
        print(f"token-panel: erased stored prompt text from {n} manus task record(s).")


# ============================================================================
# Usage Records (Anthropic, Gemini, OpenAI)
# ============================================================================

def record_usage(
    conn: sqlite3.Connection,
    provider: str,
    model: str,
    input_tokens: int,
    output_tokens: int,
    cost_usd: float = 0,
    session_key: str = None,
    cache_read: int = 0,
    cache_write: int = 0,
    recorded_at: datetime = None,
):
    """Record a usage event from a provider: provider, model, numbers and a time.

    There is no free-form field, so a caller has nowhere to put a prompt or a title.
    """
    ts = (recorded_at or datetime.utcnow()).isoformat()
    conn.execute("""
        INSERT INTO usage_records 
        (provider, model, session_key, input_tokens, output_tokens, 
         cache_read_tokens, cache_write_tokens, cost_usd, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    """, (
        provider, model, session_key, input_tokens, output_tokens,
        cache_read, cache_write, cost_usd, ts,
    ))
    conn.commit()
    
    # Update daily summary
    date = ts[:10]
    conn.execute("""
        INSERT INTO daily_summary (date, provider, total_input_tokens, total_output_tokens, total_cost_usd, request_count)
        VALUES (?, ?, ?, ?, ?, 1)
        ON CONFLICT(date, provider) DO UPDATE SET
            total_input_tokens = total_input_tokens + excluded.total_input_tokens,
            total_output_tokens = total_output_tokens + excluded.total_output_tokens,
            total_cost_usd = total_cost_usd + excluded.total_cost_usd,
            request_count = request_count + 1
    """, (date, provider, input_tokens, output_tokens, cost_usd))
    conn.commit()


def forget_day(conn: sqlite3.Connection, provider: str, session_key: str, date: str):
    """Take out what one source recorded for `provider` on `date` (YYYY-MM-DD).

    For sources that report a running total per day: the collector asks every 30 minutes,
    and adding each answer to the last one counted the same tokens up to 48 times.
    """
    row = conn.execute("""
        SELECT COUNT(*) AS n, TOTAL(input_tokens) AS i, TOTAL(output_tokens) AS o, TOTAL(cost_usd) AS c
        FROM usage_records WHERE provider = ? AND session_key = ? AND substr(recorded_at, 1, 10) = ?
    """, (provider, session_key, date)).fetchone()
    if not row["n"]:
        return
    conn.execute(
        "DELETE FROM usage_records WHERE provider = ? AND session_key = ? AND substr(recorded_at, 1, 10) = ?",
        (provider, session_key, date),
    )
    conn.execute("""
        UPDATE daily_summary SET
            total_input_tokens = total_input_tokens - ?,
            total_output_tokens = total_output_tokens - ?,
            total_cost_usd = total_cost_usd - ?,
            request_count = request_count - ?
        WHERE date = ? AND provider = ?
    """, (int(row["i"]), int(row["o"]), row["c"], row["n"], date, provider))
    conn.commit()


# ============================================================================
# Manus Tasks
# ============================================================================

def record_manus_task(
    conn: sqlite3.Connection,
    task_id: str,
    credits_used: int,
    status: str = "completed",
    started_at: datetime = None,
    completed_at: datetime = None,
):
    """Record a Manus task completion — id, credits, status and timestamps only.

    There is no `description` and no free-form parameter. Callers that used to pass prompt
    text have nowhere to put it, which is the point. A task reported again replaces its own
    earlier number: only the difference is added to the day.
    """
    now = datetime.utcnow().isoformat()
    before = conn.execute("SELECT credits_used FROM manus_tasks WHERE task_id = ?", (task_id,)).fetchone()
    conn.execute("""
        INSERT INTO manus_tasks (task_id, credits_used, status, started_at, completed_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
            credits_used = excluded.credits_used,
            status = excluded.status,
            completed_at = excluded.completed_at
    """, (
        task_id, credits_used, status,
        started_at.isoformat() if started_at else None,
        (completed_at or datetime.utcnow()).isoformat(),
    ))
    conn.commit()
    
    # Update daily summary
    date = now[:10]
    conn.execute("""
        INSERT INTO daily_summary (date, provider, total_credits, request_count)
        VALUES (?, 'manus', ?, ?)
        ON CONFLICT(date, provider) DO UPDATE SET
            total_credits = total_credits + excluded.total_credits,
            request_count = request_count + excluded.request_count
    """, (date, credits_used - (before["credits_used"] if before else 0), 0 if before else 1))
    conn.commit()


# ============================================================================
# Budget Management
# ============================================================================

def set_budget(conn: sqlite3.Connection, provider: str, monthly_limit: float, alert_threshold: float = 0.8):
    """Set or update a monthly budget for a provider."""
    conn.execute("""
        INSERT INTO budgets (provider, monthly_limit, alert_threshold, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(provider) DO UPDATE SET
            monthly_limit = excluded.monthly_limit,
            alert_threshold = excluded.alert_threshold,
            updated_at = CURRENT_TIMESTAMP
    """, (provider, monthly_limit, alert_threshold))
    conn.commit()


def get_budget(conn: sqlite3.Connection, provider: str) -> Optional[dict]:
    """Get budget for a provider."""
    row = conn.execute(
        "SELECT * FROM budgets WHERE provider = ?", (provider,)
    ).fetchone()
    return dict(row) if row else None


# ============================================================================
# Queries
# ============================================================================

def get_monthly_summary(conn: sqlite3.Connection, year: int, month: int) -> list[dict]:
    """Get summary for a specific month."""
    date_prefix = f"{year:04d}-{month:02d}"
    rows = conn.execute("""
        SELECT 
            provider,
            SUM(total_input_tokens) as input_tokens,
            SUM(total_output_tokens) as output_tokens,
            SUM(total_cost_usd) as cost_usd,
            SUM(total_credits) as credits,
            SUM(request_count) as requests
        FROM daily_summary
        WHERE date LIKE ?
        GROUP BY provider
    """, (f"{date_prefix}%",)).fetchall()
    return [dict(r) for r in rows]


def get_daily_breakdown(conn: sqlite3.Connection, provider: str, days: int = 30) -> list[dict]:
    """Get daily breakdown for a provider."""
    rows = conn.execute("""
        SELECT * FROM daily_summary
        WHERE provider = ?
        ORDER BY date DESC
        LIMIT ?
    """, (provider, days)).fetchall()
    return [dict(r) for r in rows]


def get_budget_status(conn: sqlite3.Connection) -> list[dict]:
    """Get current budget status for all providers."""
    now = datetime.utcnow()
    year, month = now.year, now.month
    
    results = []
    for budget in conn.execute("SELECT * FROM budgets").fetchall():
        budget = dict(budget)
        provider = budget["provider"]
        
        # Get month-to-date usage
        summary = conn.execute("""
            SELECT 
                SUM(total_cost_usd) as cost_usd,
                SUM(total_credits) as credits
            FROM daily_summary
            WHERE provider = ? AND date LIKE ?
        """, (provider, f"{year:04d}-{month:02d}%")).fetchone()
        
        if provider == "manus":
            used = (summary["credits"] or 0) if summary else 0
        else:
            used = (summary["cost_usd"] or 0) if summary else 0
        
        limit = budget["monthly_limit"] or 0
        pct = (used / limit * 100) if limit > 0 else 0
        
        results.append({
            "provider": provider,
            "limit": limit,
            "used": used,
            "remaining": max(0, limit - used),
            "percent": round(pct, 1),
            "status": "critical" if pct >= 100 else "warning" if pct >= budget["alert_threshold"] * 100 else "ok",
            "alert_threshold": budget["alert_threshold"],
        })
    
    return results


if __name__ == "__main__":
    # Test the database
    conn = get_connection()
    print("Database initialized at:", DEFAULT_DB_PATH)
    
    # Set some test budgets
    set_budget(conn, "anthropic", 100.0)
    set_budget(conn, "manus", 500)
    set_budget(conn, "gemini", 50.0)
    
    print("Budgets:", get_budget_status(conn))
