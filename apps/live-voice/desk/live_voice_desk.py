#!/usr/bin/env python3
"""Live voice for the mega-chats, Desk1 half: fast speech recognition and plain speech synthesis.

FORK 2026-12-28 (ticket my6wrh61): the Pi's live-voice service sends each spoken turn here and asks
for each sentence of the answer as audio. This server keeps both models warm:

    GET  /health                          → {"ok", "asr", "device", "tts": ["en", "es"]}
    POST /asr?lang=en|es&prompt=<words>   body: webm/ogg/wav bytes → {"text", "lang", "audio_s", "ms"}
    POST /tts  {"text", "lang"}           → audio/wav (Piper, plain voice, no effects)
    Authorization: Bearer <token>         token file: $LIVE_VOICE_TOKEN_FILE

ASR is faster-whisper (large-v3-turbo, int8_float16 on the GPU; small, int8 on the CPU when the
card is not ours). The prompt carries the words the owner will say (worker titles, area names), so
"Scene" is not heard as "when low". TTS is Piper on the CPU (onnxruntime).

Audio and text stay in memory. Nothing is written to disk; the log has sizes and times only.
One request uses the GPU at a time.
"""

from __future__ import annotations

import ctypes
import glob
import hmac
import io
import json
import os
import subprocess
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOST = os.environ.get("LIVE_VOICE_HOST", "127.0.0.1")
PORT = int(os.environ.get("LIVE_VOICE_PORT", "8774"))
TOKEN_FILE = os.environ.get("LIVE_VOICE_TOKEN_FILE", os.path.expanduser("~/.config/live-voice/token"))
VOICES_DIR = os.environ.get("LIVE_VOICE_VOICES", os.path.expanduser("~/live-voice-desk/voices"))
# auto = the GPU when CUDA works, else the CPU; cpu = never touch the card (another job owns it).
DEVICE_WANTED = os.environ.get("LIVE_VOICE_DEVICE", "auto")
GPU_MODEL = os.environ.get("LIVE_VOICE_ASR_GPU", "large-v3-turbo")
CPU_MODEL = os.environ.get("LIVE_VOICE_ASR_CPU", "small")
VOICES = {"en": "en_GB-alan-medium", "es": "es_ES-davefx-medium"}
LANGS = tuple(VOICES)
MAX_AUDIO_BYTES = 8 * 1024 * 1024  # a spoken turn is seconds long; this is minutes of Opus
MAX_PROMPT_CHARS = 400
MAX_TTS_CHARS = 600
LENGTH_SCALE = 0.9


# ── pure helpers (tested) ─────────────────────────────────────────────────────────────────────
def authorised(header: str | None, token: str) -> bool:
    """True only for exactly "Bearer <token>", compared in constant time."""
    if not token:
        return False
    return hmac.compare_digest((header or "").encode(), f"Bearer {token}".encode())


def clip_prompt(prompt: str, limit: int = MAX_PROMPT_CHARS) -> str:
    """The vocabulary prompt cut to `limit` characters, at a word or comma boundary."""
    prompt = " ".join((prompt or "").split())
    if len(prompt) <= limit:
        return prompt
    cut = prompt[:limit]
    at = max(cut.rfind(" "), cut.rfind(","))
    return (cut[:at] if at > 0 else cut).rstrip(" ,")


def parse_asr_query(query: str) -> tuple[str, str]:
    """(lang, prompt) from the /asr query string. Raises ValueError for a language we lack."""
    q = parse_qs(query or "")
    lang = (q.get("lang", ["en"])[0] or "en").split("-")[0].lower()
    if lang not in LANGS:
        raise ValueError(f"language {lang} not supported")
    return lang, clip_prompt(q.get("prompt", [""])[0])


def parse_tts_body(raw: bytes) -> tuple[str, str]:
    """(text, lang) from the /tts JSON body. Raises ValueError for empty, too long or bad input."""
    try:
        body = json.loads(raw.decode("utf-8") or "{}")
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("body is not JSON") from error
    if not isinstance(body, dict):
        raise ValueError("body is not a JSON object")
    text = " ".join(str(body.get("text") or "").split())
    lang = str(body.get("lang") or "en").split("-")[0].lower()
    if lang not in LANGS:
        raise ValueError(f"language {lang} not supported")
    if not text:
        raise ValueError("text is empty")
    if len(text) > MAX_TTS_CHARS:
        raise ValueError(f"text longer than {MAX_TTS_CHARS} characters")
    return text, lang


# ── models ────────────────────────────────────────────────────────────────────────────────────
def _preload_cuda_libs() -> None:
    """ctranslate2 opens libcublas/libcudnn by name; the pip wheels put them in site-packages,
    which the loader does not search. Loading them first by full path satisfies the later lookup."""
    for pattern in ("nvidia/cublas/lib/libcublasLt.so.*", "nvidia/cublas/lib/libcublas.so.*",
                    "nvidia/cudnn/lib/libcudnn*.so.*"):
        for base in sys.path:
            for path in sorted(glob.glob(os.path.join(base, pattern))):
                try:
                    ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
                except OSError:
                    pass


def load_asr():
    from faster_whisper import WhisperModel

    if DEVICE_WANTED != "cpu":
        _preload_cuda_libs()
        try:
            import ctranslate2

            if ctranslate2.get_cuda_device_count() > 0:
                return WhisperModel(GPU_MODEL, device="cuda", compute_type="int8_float16"), GPU_MODEL, "cuda"
        except Exception as error:  # noqa: BLE001 — any CUDA failure means the CPU path
            print(f"[live-voice-desk] cuda unavailable: {error!r}", file=sys.stderr, flush=True)
        if DEVICE_WANTED == "cuda":
            raise SystemExit("[live-voice-desk] LIVE_VOICE_DEVICE=cuda but CUDA did not start")
    return WhisperModel(CPU_MODEL, device="cpu", compute_type="int8", cpu_threads=8), CPU_MODEL, "cpu"


def _piper():
    try:  # piper-tts >= 1.4 renamed the module
        import piper_tts as piper
    except ImportError:
        import piper
    return piper


def load_voices() -> dict:
    PiperVoice = _piper().PiperVoice

    return {lang: PiperVoice.load(os.path.join(VOICES_DIR, f"{name}.onnx")) for lang, name in VOICES.items()}


def decode_audio(data: bytes):
    import numpy as np

    out = subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", "pipe:0", "-f", "s16le",
         "-ac", "1", "-ar", "16000", "pipe:1"],
        input=data, capture_output=True, timeout=30, check=True,
    ).stdout
    return np.frombuffer(out, np.int16).astype(np.float32) / 32768.0


def transcribe(model, audio, lang: str, prompt: str) -> str:
    segments, _info = model.transcribe(
        audio,
        language=lang,
        task="transcribe",
        beam_size=1,
        vad_filter=True,
        condition_on_previous_text=False,
        initial_prompt=prompt or None,
    )
    return " ".join(s.text.strip() for s in segments if s.text.strip())


def synthesize(voice, text: str) -> bytes:
    """WAV bytes of `text`, plain voice, a little faster than Piper's default."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        config = getattr(_piper(), "SynthesisConfig", None)
        if config is not None:  # piper-tts >= 1.3
            voice.synthesize_wav(text, wav, syn_config=config(length_scale=LENGTH_SCALE))
        else:  # piper-tts 1.2
            voice.synthesize(text, wav, length_scale=LENGTH_SCALE)
    return buf.getvalue()


# ── server ────────────────────────────────────────────────────────────────────────────────────
class State:
    token = ""
    asr = None
    asr_name = ""
    device = ""
    voices: dict = {}
    gpu = threading.Lock()
    tts_locks = {lang: threading.Lock() for lang in LANGS}


def log(line: str) -> None:
    print(f"[live-voice-desk] {line}", flush=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "live-voice-desk/1"

    def _json(self, code: int, body: dict) -> None:
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self, limit: int) -> bytes | None:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > limit:
            self._json(413, {"error": "body missing or too large"})
            return None
        return self.rfile.read(length)

    def do_GET(self):  # noqa: N802
        if urlparse(self.path).path == "/health":
            return self._json(200, {"ok": True, "asr": State.asr_name, "device": State.device,
                                    "tts": sorted(State.voices)})
        self._json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        url = urlparse(self.path)
        if url.path not in ("/asr", "/tts"):
            return self._json(404, {"error": "not found"})
        if not authorised(self.headers.get("Authorization"), State.token):
            return self._json(401, {"error": "unauthorized"})
        if url.path == "/asr":
            return self._asr(url.query)
        return self._tts()

    def _asr(self, query: str) -> None:
        try:
            lang, prompt = parse_asr_query(query)
        except ValueError as error:
            return self._json(400, {"error": str(error)})
        data = self._body(MAX_AUDIO_BYTES)
        if data is None:
            return
        started = time.time()
        try:
            audio = decode_audio(data)
        except Exception as error:  # noqa: BLE001
            print(f"[live-voice-desk] decode failed: {type(error).__name__}", file=sys.stderr, flush=True)
            return self._json(400, {"error": "audio could not be decoded"})
        decoded = time.time()
        with State.gpu:
            waited = time.time()
            try:
                text = transcribe(State.asr, audio, lang, prompt)
            except Exception as error:  # noqa: BLE001
                print(f"[live-voice-desk] asr failed: {type(error).__name__}", file=sys.stderr, flush=True)
                return self._json(500, {"error": "transcription failed"})
        done = time.time()
        ms = {"decode": round((decoded - started) * 1000), "queue": round((waited - decoded) * 1000),
              "asr": round((done - waited) * 1000), "total": round((done - started) * 1000)}
        audio_s = round(len(audio) / 16000, 2)
        log(f"asr {lang} in={len(data)}B audio={audio_s}s prompt={len(prompt)}c out={len(text)}c "
            f"{ms['total']}ms (asr {ms['asr']})")
        self._json(200, {"text": text, "lang": lang, "audio_s": audio_s, "ms": ms})

    def _tts(self) -> None:
        raw = self._body(16 * 1024)
        if raw is None:
            return
        try:
            text, lang = parse_tts_body(raw)
        except ValueError as error:
            return self._json(400, {"error": str(error)})
        started = time.time()
        try:
            with State.tts_locks[lang]:
                wav = synthesize(State.voices[lang], text)
        except Exception as error:  # noqa: BLE001
            print(f"[live-voice-desk] tts failed: {type(error).__name__}", file=sys.stderr, flush=True)
            return self._json(500, {"error": "synthesis failed"})
        took = round((time.time() - started) * 1000)
        log(f"tts {lang} in={len(text)}c out={len(wav)}B {took}ms")
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(wav)))
        self.send_header("X-Synth-Ms", str(took))
        self.end_headers()
        self.wfile.write(wav)

    def log_message(self, fmt, *args):  # one line per request is printed above
        return


def main() -> None:
    import numpy as np

    State.token = open(TOKEN_FILE, encoding="utf-8").read().strip()
    t0 = time.time()
    State.asr, State.asr_name, State.device = load_asr()
    transcribe(State.asr, np.zeros(16000, np.float32), "en", "")  # warm the decoder
    log(f"asr {State.asr_name} on {State.device} in {time.time() - t0:.1f}s")
    t0 = time.time()
    State.voices = load_voices()
    for lang, voice in State.voices.items():
        synthesize(voice, "Ready." if lang == "en" else "Listo.")
    log(f"tts {','.join(sorted(State.voices))} in {time.time() - t0:.1f}s; listening on {HOST}:{PORT}")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
