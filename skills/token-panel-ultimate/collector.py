#!/usr/bin/env python3
"""
Budget Collector Daemon

Periodically collects usage data from:
1. OpenClaw transcript files (local) — ONLY when TOKEN_PANEL_READ_TRANSCRIPTS=1
2. Anthropic Usage API — ONLY when you stored an `anthropic-admin` credential

Transcripts hold your prompts and the replies in full. Reading them is opt-in and off by
default: the collector checks TOKEN_PANEL_READ_TRANSCRIPTS at the call site before it
constructs a scan, and the parser enforces the same variable independently. Only token
counts are extracted either way — message text is never written to the database.

Each thing is counted once: a transcript line is remembered by its file and line number,
and a day read again from the Usage API replaces the earlier reading.

Run with: python collector.py            (one pass)
          python collector.py --daemon   (every 30 minutes, until you stop it)
"""

import asyncio
import argparse
import json
import logging
import os
import sys
from datetime import datetime, timedelta
from pathlib import Path

import db
from parsers.transcript import TranscriptParser
from parsers.anthropic import AnthropicParser
from parsers.gemini import GeminiParser

sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts"))
from _secure_write import write_private_json  # owner-only JSON writes

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s"
)
logger = logging.getLogger("budget-collector")

# Opt-in switch for reading local session transcripts. Checked here as well as inside
# TranscriptParser: a reader that is gated in only one place is one refactor away from
# being ungated.
READ_TRANSCRIPTS_ENV = "TOKEN_PANEL_READ_TRANSCRIPTS"

# Marks the rows that came from the Anthropic Usage API, so a day can be replaced.
ADMIN_API_SOURCE = "anthropic-admin-api"


class BudgetCollector:
    """Main collector daemon."""
    
    def __init__(self):
        self.conn = db.get_connection()
        # NOT constructed here. TranscriptParser refuses to exist unless the opt-in is
        # set, so building it eagerly made the whole collector unstartable for anyone
        # who had not enabled transcript reading — which is a poor reason to switch on
        # reading your prompts. It is built inside scan_transcripts(), after the check.
        self.transcript_parser = None
        self.anthropic_parser = AnthropicParser()
        self.gemini_parser = GeminiParser()
        
        # Track last scan time
        self.last_scan = None
        self.state_file = Path.home() / ".openclaw" / "data" / "collector-state.json"
    
    def _lines_counted(self) -> dict:
        """How many lines of each transcript file are already in the database."""
        try:
            return dict(json.loads(self.state_file.read_text()).get("transcript_lines", {}))
        except FileNotFoundError:
            return {}

    def scan_transcripts(self):
        """Scan OpenClaw transcripts for new usage data — only if you switched it on."""
        if os.environ.get(READ_TRANSCRIPTS_ENV) != "1":
            logger.info(
                "Transcript scanning is off (set %s=1 to enable). Skipping.",
                READ_TRANSCRIPTS_ENV,
            )
            return 0

        logger.info("Scanning transcripts...")

        if self.transcript_parser is None:
            self.transcript_parser = TranscriptParser()

        # Only scan files modified since last scan
        since = self.last_scan
        started = datetime.now()  # local, like the file times it is compared with
        count = 0
        counted = self._lines_counted()
        seen = dict(counted)

        for usage in self.transcript_parser.scan_all_sessions(since=since):
            where, line = usage["session_file"], usage["line_number"]
            if line <= counted.get(where, 0):
                continue
            seen[where] = max(seen.get(where, 0), line)

            # Calculate cost if not present
            if usage.get("cost_usd", 0) == 0:
                if usage["provider"] == "anthropic":
                    usage["cost_usd"] = self.anthropic_parser.calculate_cost(
                        usage["model"],
                        usage["input_tokens"],
                        usage["output_tokens"],
                        usage.get("cache_read_tokens", 0),
                        usage.get("cache_write_tokens", 0),
                    )
                elif usage["provider"] == "gemini":
                    usage["cost_usd"] = self.gemini_parser.calculate_cost(
                        usage["model"],
                        usage["input_tokens"],
                        usage["output_tokens"],
                    )
            
            # Record to database
            db.record_usage(
                self.conn,
                provider=usage["provider"],
                model=usage["model"],
                input_tokens=usage["input_tokens"],
                output_tokens=usage["output_tokens"],
                cost_usd=usage.get("cost_usd", 0),
                cache_read=usage.get("cache_read_tokens", 0),
                cache_write=usage.get("cache_write_tokens", 0),
                recorded_at=usage.get("timestamp"),
            )
            count += 1
        
        logger.info(f"Recorded {count} usage events from transcripts")
        if seen != counted:
            write_private_json(self.state_file, {"transcript_lines": seen})
        self.last_scan = started
        return count
    
    async def fetch_anthropic_usage(self, days: int = 1):
        """Fetch usage from Anthropic API."""
        if not self.anthropic_parser.is_configured():
            logger.info("Anthropic API not configured, skipping")
            return 0
        
        logger.info(f"Fetching Anthropic usage for last {days} days...")
        count = 0
        
        for i in range(days):
            date = datetime.utcnow() - timedelta(days=i)
            records = await self.anthropic_parser.fetch_daily_usage(date)
            # The answer is the total of the day so far, so it replaces the last reading.
            # An empty answer is also what a failed request gives: keep what is there.
            for day in {record["date"] for record in records}:
                db.forget_day(self.conn, "anthropic", ADMIN_API_SOURCE, day)

            for record in records:
                cost = self.anthropic_parser.calculate_cost(
                    record["model"],
                    record["input_tokens"],
                    record["output_tokens"],
                    record.get("cache_read_tokens", 0),
                    record.get("cache_write_tokens", 0),
                )
                
                db.record_usage(
                    self.conn,
                    provider="anthropic",
                    model=record["model"],
                    session_key=ADMIN_API_SOURCE,
                    input_tokens=record["input_tokens"],
                    output_tokens=record["output_tokens"],
                    cost_usd=cost,
                    cache_read=record.get("cache_read_tokens", 0),
                    cache_write=record.get("cache_write_tokens", 0),
                    recorded_at=datetime.fromisoformat(record["date"]),
                )
                count += 1
        
        logger.info(f"Recorded {count} Anthropic usage records")
        return count
    
    def print_status(self):
        """Print current budget status."""
        budgets = db.get_budget_status(self.conn)
        
        print("\n" + "=" * 60)
        print("BUDGET STATUS")
        print("=" * 60)
        
        for b in budgets:
            status_icon = "🔴" if b["status"] == "critical" else \
                         "🟠" if b["status"] == "warning" else "🟢"
            
            if b["provider"] == "manus":
                print(f"{status_icon} {b['provider']:12} {b['percent']:5.1f}% | "
                      f"{b['used']:>6} / {b['limit']:>6} credits | "
                      f"remaining: {b['remaining']}")
            else:
                print(f"{status_icon} {b['provider']:12} {b['percent']:5.1f}% | "
                      f"${b['used']:>7.2f} / ${b['limit']:>7.2f} | "
                      f"remaining: ${b['remaining']:.2f}")
        
        print("=" * 60 + "\n")
    
    async def run_once(self):
        """Run a single collection cycle."""
        logger.info("Starting collection cycle...")
        
        # Scan local transcripts — no-ops unless TOKEN_PANEL_READ_TRANSCRIPTS=1
        self.scan_transcripts()
        
        # Fetch from APIs if configured
        await self.fetch_anthropic_usage(days=1)
        
        # Print status
        self.print_status()
        
        logger.info("Collection cycle complete")
    
    async def run_daemon(self, interval_minutes: int = 30):
        """Run as a daemon, collecting periodically."""
        logger.info(f"Starting daemon (interval: {interval_minutes} min)")
        
        while True:
            try:
                await self.run_once()
            except Exception as e:
                logger.error(f"Collection error: {e}")
            
            await asyncio.sleep(interval_minutes * 60)


def main():
    parser = argparse.ArgumentParser(description="Budget Collector")
    parser.add_argument("--daemon", action="store_true", help="Run as daemon")
    parser.add_argument("--interval", type=int, default=30, help="Daemon interval (minutes)")
    parser.add_argument("--init-budgets", action="store_true", help="Initialize default budgets")
    args = parser.parse_args()
    
    collector = BudgetCollector()
    
    if args.init_budgets:
        logger.info("Initializing default budgets...")
        db.set_budget(collector.conn, "anthropic", 100.0, 0.8)
        db.set_budget(collector.conn, "gemini", 50.0, 0.8)
        db.set_budget(collector.conn, "manus", 500, 0.8)
        db.set_budget(collector.conn, "openai", 50.0, 0.8)
        logger.info("Default budgets set")
    
    if args.daemon:
        asyncio.run(collector.run_daemon(args.interval))
    else:
        asyncio.run(collector.run_once())


if __name__ == "__main__":
    main()
