"""Pure-function tests for live_voice_desk.py (no models are loaded)."""

import json

import pytest

import live_voice_desk as lv


def test_auth_exact_bearer_only():
    assert lv.authorised("Bearer s3cret", "s3cret")
    assert not lv.authorised("Bearer s3cre", "s3cret")
    assert not lv.authorised("s3cret", "s3cret")
    assert not lv.authorised("bearer s3cret", "s3cret")
    assert not lv.authorised(None, "s3cret")
    assert not lv.authorised("Bearer ", "")  # an empty token file never opens the door


def test_query_language_and_prompt():
    assert lv.parse_asr_query("lang=es&prompt=Scene%2C%20TinkerClaw") == ("es", "Scene, TinkerClaw")
    assert lv.parse_asr_query("") == ("en", "")
    assert lv.parse_asr_query("lang=en-GB")[0] == "en"
    with pytest.raises(ValueError):
        lv.parse_asr_query("lang=fr")


def test_prompt_clipped_at_a_boundary():
    words = ", ".join(f"word{i}" for i in range(200))
    out = lv.clip_prompt(words)
    assert len(out) <= lv.MAX_PROMPT_CHARS
    assert words.startswith(out)
    assert out.split(", ")[-1] in words.split(", ") and not out.endswith(",")  # no half word
    assert lv.clip_prompt("  a   b ") == "a b"
    assert lv.clip_prompt("x" * 500) == "x" * 400  # one long word is cut hard


def test_tts_text_cap_and_validation():
    ok = json.dumps({"text": "Hello  there.", "lang": "en"}).encode()
    assert lv.parse_tts_body(ok) == ("Hello there.", "en")
    assert lv.parse_tts_body(json.dumps({"text": "a" * 600}).encode()) == ("a" * 600, "en")
    for bad in ({"text": "a" * 601}, {"text": ""}, {"text": "hola", "lang": "fr"}):
        with pytest.raises(ValueError):
            lv.parse_tts_body(json.dumps(bad).encode())
    with pytest.raises(ValueError):
        lv.parse_tts_body(b"not json")
    with pytest.raises(ValueError):
        lv.parse_tts_body(b"[1, 2]")
