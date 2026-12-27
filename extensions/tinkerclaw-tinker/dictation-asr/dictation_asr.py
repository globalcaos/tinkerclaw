#!/usr/bin/env python3
"""Dictation ASR for the Tinker composer: Whisper with a confidence and alternatives per word.

FORK 2026-12-20: each dictated word carries its confidence and the other probable readings. The browser's
recognizer gives one confidence per phrase, so the page also records the take and posts it here
when the take ends. This server keeps one Whisper model warm on the GPU and answers

    POST /transcribe?lang=ca&beam=4      body: the recorded audio (webm/ogg/mp4/wav bytes)
    Authorization: Bearer <token>        token file: $DICTATION_ASR_TOKEN_FILE

with {"text", "words": [{"w", "p", "dis", "alts"}], "ms", "audio_s", "model"}.

  p     Whisper's own word probability (openai-whisper timing.py: the mean probability of the
        word's text tokens in a teacher-forced pass). It is not calibrated; the page maps it to
        red/orange/normal with thresholds measured on the owner's speech.
  dis   True when a competing beam hypothesis reads this word differently.
  alts  The other readings of this word from the competing beam hypotheses, best first. They are
        whole words (or a short phrase when the beams split differently), never sub-word pieces.
        An empty list is honest: the beams agreed.

Audio is decoded in memory and never written to disk. One request uses the GPU at a time.
"""

from __future__ import annotations

import difflib
import hmac
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np
import torch
import whisper
from whisper import decoding as D
from whisper.tokenizer import get_tokenizer

# The first model answers by default; a request may name another one of the list (?model=).
MODEL_NAMES = [
    m.strip() for m in os.environ.get("DICTATION_ASR_MODELS", "turbo").split(",") if m.strip()
]
HOST = os.environ.get("DICTATION_ASR_HOST", "127.0.0.1")
PORT = int(os.environ.get("DICTATION_ASR_PORT", "8771"))
TOKEN_FILE = os.environ.get(
    "DICTATION_ASR_TOKEN_FILE", os.path.expanduser("~/.config/dictation-asr/token")
)
MAX_BYTES = 12 * 1024 * 1024  # ~60 min of 24 kbit/s Opus; a dictation take is far shorter
LANGS = {"en", "es", "ca"}

TOKEN = open(TOKEN_FILE, encoding="utf-8").read().strip()
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
MODELS = {}
for _name in MODEL_NAMES:
    t0 = time.time()
    MODELS[_name] = whisper.load_model(_name, device=DEVICE)
    print(f"[dictation-asr] {_name} on {DEVICE} in {time.time() - t0:.1f}s", flush=True)
GPU = threading.Lock()

# ── capture every hypothesis the decoder ranked, not only the winner ─────────────────────────
_capture = threading.local()
_orig_run = D.DecodingTask.run
_orig_rank = D.MaximumLikelihoodRanker.rank


def _run(self, mel):
    _capture.temperature = float(self.options.temperature or 0.0)
    return _orig_run(self, mel)


def _rank(self, tokens, sum_logprobs):
    selected = _orig_rank(self, tokens, sum_logprobs)
    log = getattr(_capture, "log", None)
    if log is not None:
        log.append(
            {
                "temperature": getattr(_capture, "temperature", 0.0),
                "tokens": [[t.tolist() for t in group] for group in tokens],
                "sum_logprobs": [[float(x) for x in group] for group in sum_logprobs],
                "selected": [int(i) for i in selected],
            }
        )
    return selected


D.DecodingTask.run = _run
D.MaximumLikelihoodRanker.rank = _rank

_PUNCT = re.compile(r"[^\w'’-]+", re.UNICODE)


def norm(word: str) -> str:
    return _PUNCT.sub("", word.lower().replace("’", "'"))


def decode_audio(data: bytes) -> np.ndarray:
    out = subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", "pipe:0", "-f", "s16le",
         "-ac", "1", "-ar", "16000", "pipe:1"],
        input=data, capture_output=True, timeout=60, check=True,
    ).stdout
    return np.frombuffer(out, np.int16).astype(np.float32) / 32768.0


def hypothesis_words(tokenizer, tokens: list[int]) -> list[str]:
    text = tokenizer.decode([t for t in tokens if t < tokenizer.eot])
    return [w for w in text.split() if norm(w)]


def windows(log: list[dict]) -> list[dict]:
    """The decode that transcribe() kept for each 30 s window: a window starts with its
    temperature-0 attempt; fallbacks at higher temperatures replace it."""
    kept: list[dict] = []
    for entry in log:
        if entry["temperature"] == 0.0 or not kept:
            kept.append(entry)
        else:
            kept[-1] = entry
    return kept


def alternatives_for(tokenizer, entry: dict) -> tuple[list[str], list[list[dict]]]:
    """Best hypothesis words of one window, and per word the competing readings."""
    group = entry["tokens"][0]
    scores = entry["sum_logprobs"][0]
    best_i = entry["selected"][0]
    best = hypothesis_words(tokenizer, group[best_i])
    alts: list[list[dict]] = [[] for _ in best]
    # Length-normalised log probability, so a shorter hypothesis does not win the ordering.
    norm_score = [s / max(1, len(t)) for s, t in zip(scores, group)]
    order = sorted((i for i in range(len(group)) if i != best_i), key=lambda i: -norm_score[i])
    best_n = [norm(w) for w in best]
    for i in order:
        other = hypothesis_words(tokenizer, group[i])
        sm = difflib.SequenceMatcher(None, best_n, [norm(w) for w in other], autojunk=False)
        for op, i1, i2, j1, j2 in sm.get_opcodes():
            if op == "equal":
                continue
            if op == "replace" and i2 - i1 == j2 - j1:
                pairs = [(i1 + k, [other[j1 + k]]) for k in range(i2 - i1)]
            elif op in ("replace", "delete"):
                # The beams split the words differently: the whole competing phrase rides on the
                # first word of the span, and every word in the span is marked as disputed.
                pairs = [(i1, other[j1:j2])] + [(k, None) for k in range(i1 + 1, i2)]
            else:  # insert: the competitor has extra words between two of ours
                pairs = [(max(0, i1 - 1), None)] if best else []
            for at, words in pairs:
                if at >= len(alts):
                    continue
                entry_alts = alts[at]
                if words is None:
                    entry_alts.append({"w": None, "score": norm_score[i]})
                    continue
                text = " ".join(words)
                if norm(text) == best_n[at] or any(a["w"] == text for a in entry_alts):
                    continue
                entry_alts.append({"w": text, "score": norm_score[i], "span": i2 - i1})
    return best, alts


def transcribe(model, audio: np.ndarray, lang: str, beam: int) -> dict:
    _capture.log = []
    try:
        result = model.transcribe(
            audio,
            language=lang,
            task="transcribe",
            beam_size=beam,
            best_of=beam,
            word_timestamps=True,
            condition_on_previous_text=False,
            # No timestamp tokens: the beams then differ in words, not in where a segment ends.
            without_timestamps=True,
            fp16=DEVICE == "cuda",
            verbose=None,
        )
        log = _capture.log
    finally:
        _capture.log = None
    tokenizer = get_tokenizer(
        model.is_multilingual, num_languages=model.num_languages, language=lang, task="transcribe"
    )
    words = [w for seg in result.get("segments", []) for w in seg.get("words", [])]
    out = [
        {"w": w["word"].strip(), "p": round(float(w["probability"]), 4), "dis": False, "alts": []}
        for w in words
        if w["word"].strip()
    ]
    # Concatenate each kept window's best words with their alternatives, then align that list to
    # the words transcribe() returned (it may drop a silent window or trim a hallucination).
    flat_words: list[str] = []
    flat_alts: list[list[dict]] = []
    for entry in windows(log):
        best, alts = alternatives_for(tokenizer, entry)
        flat_words += best
        flat_alts += alts
    sm = difflib.SequenceMatcher(
        None, [norm(w) for w in flat_words], [norm(w["w"]) for w in out], autojunk=False
    )
    for a, b, size in sm.get_matching_blocks():
        for k in range(size):
            cands = flat_alts[a + k]
            if not cands:
                continue
            target = out[b + k]
            target["dis"] = True
            seen = set()
            for c in sorted(cands, key=lambda c: -c["score"]):
                if c["w"] and c["w"] not in seen and len(target["alts"]) < 3:
                    seen.add(c["w"])
                    target["alts"].append(c["w"])
    return {"text": " ".join(w["w"] for w in out), "words": out}


class Handler(BaseHTTPRequestHandler):
    server_version = "dictation-asr/1"

    def _json(self, code: int, body: dict) -> None:
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorised(self) -> bool:
        got = self.headers.get("Authorization", "")
        return hmac.compare_digest(got.encode(), f"Bearer {TOKEN}".encode())

    def do_GET(self):  # noqa: N802
        if urlparse(self.path).path == "/health":
            self._json(200, {"ok": True, "models": MODEL_NAMES, "device": DEVICE})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        url = urlparse(self.path)
        if url.path != "/transcribe":
            return self._json(404, {"error": "not found"})
        if not self._authorised():
            return self._json(401, {"error": "unauthorized"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BYTES:
            return self._json(413, {"error": "audio missing or too large"})
        q = parse_qs(url.query)
        lang = (q.get("lang", ["en"])[0] or "en").split("-")[0].lower()
        if lang not in LANGS:
            return self._json(400, {"error": f"language {lang} not supported"})
        beam = min(5, max(1, int(q.get("beam", ["4"])[0] or 4)))
        name = q.get("model", [MODEL_NAMES[0]])[0] or MODEL_NAMES[0]
        if name not in MODELS:
            return self._json(400, {"error": f"model {name} is not loaded"})
        data = self.rfile.read(length)
        started = time.time()
        try:
            audio = decode_audio(data)
        except Exception as error:  # noqa: BLE001
            print(f"[dictation-asr] decode failed: {error!r}", file=sys.stderr, flush=True)
            return self._json(400, {"error": "audio could not be decoded"})
        decoded = time.time()
        with GPU:
            waited = time.time()
            try:
                body = transcribe(MODELS[name], audio, lang, beam)
            except Exception as error:  # noqa: BLE001
                print(f"[dictation-asr] transcribe failed: {error!r}", file=sys.stderr, flush=True)
                return self._json(500, {"error": "transcription failed"})
        done = time.time()
        body.update(
            {
                "model": name,
                "lang": lang,
                "beam": beam,
                "audio_s": round(len(audio) / 16000, 2),
                "ms": {
                    "decode": round((decoded - started) * 1000),
                    "queue": round((waited - decoded) * 1000),
                    "asr": round((done - waited) * 1000),
                    "total": round((done - started) * 1000),
                },
            }
        )
        print(
            f"[dictation-asr] {lang} {body['audio_s']}s audio, {len(body['words'])} words, "
            f"{body['ms']['total']} ms",
            flush=True,
        )
        self._json(200, body)

    def log_message(self, fmt, *args):  # one line per request is printed above
        return


if __name__ == "__main__":
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
