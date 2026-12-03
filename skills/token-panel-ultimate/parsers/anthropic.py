"""
Anthropic Usage API Parser

Fetches usage data from Anthropic's Admin API.
Credential: an Anthropic ADMIN API key stored by you via
`secretstore.py --login anthropic-admin` (OS keychain), or TOKEN_PANEL_ANTHROPIC_ADMIN_KEY.
A generic ANTHROPIC_ADMIN_API_KEY from the environment is used only with
TOKEN_PANEL_ALLOW_PROVIDER_ENV=1 — it belongs to other tools too. This is a separate slot
from the `anthropic` subscription token used by scripts/claude-usage-fetch.py; neither
credential is ever sent to the other's endpoint.

One request is made per day asked for, to the endpoint documented here:
https://platform.claude.com/docs/en/build-with-claude/usage-cost-api
(up to 2.6.3 the path was one that Anthropic does not document, so no usage ever came back)
"""

import os
import httpx
from datetime import datetime, timedelta
from functools import cached_property
from typing import Optional
import logging

from secretstore import get_secret

logger = logging.getLogger(__name__)

# Pricing per million tokens (as of 2026)
PRICING = {
    "claude-opus-4-5": {"input": 5.0, "output": 25.0},
    "claude-opus-4": {"input": 5.0, "output": 25.0},
    "claude-sonnet-4-5": {"input": 3.0, "output": 15.0},
    "claude-sonnet-4": {"input": 3.0, "output": 15.0},
    "claude-haiku-4-5": {"input": 1.0, "output": 5.0},
    "claude-haiku-4": {"input": 0.25, "output": 1.25},
    "claude-3-5-sonnet": {"input": 3.0, "output": 15.0},
    "claude-3-opus": {"input": 15.0, "output": 75.0},
    "claude-3-sonnet": {"input": 3.0, "output": 15.0},
    "claude-3-haiku": {"input": 0.25, "output": 1.25},
}

# Cache discount
CACHE_READ_DISCOUNT = 0.1  # 90% off for cache reads
CACHE_WRITE_PREMIUM = 1.25  # 25% extra for cache writes


class AnthropicParser:
    """Parse usage data from Anthropic's API."""
    
    def __init__(self, admin_api_key: Optional[str] = None):
        self._given_key = admin_api_key
        self.base_url = "https://api.anthropic.com/v1"

    @cached_property
    def api_key(self) -> Optional[str]:
        """The Admin key, read the first time the usage report is asked for."""
        return self._given_key or get_secret("anthropic-admin")[0]

    def is_configured(self) -> bool:
        """Check if the parser has required credentials."""
        return bool(self.api_key)
    
    def calculate_cost(
        self,
        model: str,
        input_tokens: int,
        output_tokens: int,
        cache_read_tokens: int = 0,
        cache_write_tokens: int = 0,
    ) -> float:
        """Calculate cost for a request."""
        # Normalize model name
        model_key = model.lower().replace("anthropic/", "")
        pricing = PRICING.get(model_key, PRICING.get("claude-sonnet-4"))
        
        if not pricing:
            logger.warning(f"Unknown model: {model}, using default pricing")
            pricing = {"input": 3.0, "output": 15.0}
        
        # Calculate costs (per million tokens)
        input_cost = (input_tokens / 1_000_000) * pricing["input"]
        output_cost = (output_tokens / 1_000_000) * pricing["output"]
        
        # Cache adjustments
        cache_read_cost = (cache_read_tokens / 1_000_000) * pricing["input"] * CACHE_READ_DISCOUNT
        cache_write_cost = (cache_write_tokens / 1_000_000) * pricing["input"] * CACHE_WRITE_PREMIUM
        
        return input_cost + output_cost + cache_read_cost + cache_write_cost
    
    @staticmethod
    def parse_usage_report(report: dict, date_str: str) -> list[dict]:
        """Turn a usage report (one bucket per day, one result per model) into records."""
        records = []
        for bucket in report.get("data", []):
            for usage in bucket.get("results", []):
                records.append({
                    "model": usage.get("model") or "unknown",
                    "input_tokens": usage.get("uncached_input_tokens", 0),
                    "output_tokens": usage.get("output_tokens", 0),
                    "cache_read_tokens": usage.get("cache_read_input_tokens", 0),
                    "cache_write_tokens": sum((usage.get("cache_creation") or {}).values()),
                    "date": date_str,
                })
        return records

    async def fetch_daily_usage(self, date: datetime) -> list[dict]:
        """Fetch usage for a specific day from the Admin API."""
        if not self.api_key:
            logger.warning("no Anthropic Admin key stored; run: secretstore.py --login anthropic-admin")
            return []
        
        date_str = date.strftime("%Y-%m-%d")
        next_day = (date + timedelta(days=1)).strftime("%Y-%m-%d")
        
        async with httpx.AsyncClient() as client:
            try:
                response = await client.get(
                    f"{self.base_url}/organizations/usage_report/messages",
                    headers={
                        "x-api-key": self.api_key,
                        "anthropic-version": "2023-06-01",
                    },
                    params={
                        "starting_at": f"{date_str}T00:00:00Z",
                        "ending_at": f"{next_day}T00:00:00Z",
                        "bucket_width": "1d",
                        "group_by[]": "model",
                    },
                    timeout=30,
                )
                response.raise_for_status()
                return self.parse_usage_report(response.json(), date_str)

            except httpx.HTTPError as e:
                logger.error(f"Failed to fetch Anthropic usage: {e}")
                return []
    
    def parse_response_usage(self, response: dict) -> dict:
        """Parse usage from an API response (for real-time tracking)."""
        usage = response.get("usage", {})
        model = response.get("model", "unknown")
        
        input_tokens = usage.get("input_tokens", 0)
        output_tokens = usage.get("output_tokens", 0)
        cache_read = usage.get("cache_read_input_tokens", 0)
        cache_write = usage.get("cache_creation_input_tokens", 0)
        
        cost = self.calculate_cost(model, input_tokens, output_tokens, cache_read, cache_write)
        
        return {
            "provider": "anthropic",
            "model": model,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cache_read_tokens": cache_read,
            "cache_write_tokens": cache_write,
            "cost_usd": cost,
        }


# Singleton instance
_parser = None

def get_parser() -> AnthropicParser:
    global _parser
    if _parser is None:
        _parser = AnthropicParser()
    return _parser
