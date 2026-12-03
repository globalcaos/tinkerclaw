"""What a set of live probes says about a key, shared by the Gemini and OpenAI fetchers.

Only an answer from the provider counts. Before 2.6.4 the Gemini fetcher said "valid" when
every probe had failed, and the OpenAI one said "valid" without making a call at all.
"""


def key_status(probes: dict) -> str:
    if not probes:
        return "not checked (no --probe)"
    results = list(probes.values())
    if any(r.get("status") == "ok" for r in results):
        return "valid"
    # Google answers a bad key with HTTP 400 and the reason API_KEY_INVALID.
    if any(r.get("code") in (401, 403) or "API_KEY_INVALID" in str(r.get("message", "")) for r in results):
        return "rejected"
    return "not confirmed (no probe succeeded)"
