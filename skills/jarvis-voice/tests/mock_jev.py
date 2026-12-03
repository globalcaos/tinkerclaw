#!/usr/bin/env python3
"""A stand-in for api.typesafe.ai: the bearer key picks the behaviour.

  key "ok-<lang>"   200, Jev picks <lang> with p=0.97
  key "unsure"      200, picks "ca" with p=0.40
  key "garbage"     200, body is not JSON
  key "http-<code>" that HTTP status (401 refused key, 402 no credit, 500 ...)
  key "slow"        answers after 4 s (longer than the client timeout)

Usage: mock_jev.py <port-file>   (binds a free port, writes it to <port-file>)
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle(self):
        # "slow" answers after the client gave up; its hang-up is expected.
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        key = self.headers.get("Authorization", "").removeprefix("Bearer ")
        assert "language" in body.get("questions", {}), body
        if key.startswith("http-"):
            self.send_response(int(key[5:]))
            self.end_headers()
            self.wfile.write(b'{"error":"mock"}')
            return
        if key == "slow":
            time.sleep(4)
        if key == "garbage":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"<html>not json")
            return
        lang, p = ("ca", 0.40) if key == "unsure" else (key.removeprefix("ok-"), 0.97)
        answer = {
            "type": "choice",
            "choice": lang,
            "confidence": p,
            "probabilities": {lang: p, "en": round(1 - p, 2)},
        }
        out = {"model": "jev-mock", "answers": {"language": answer}, "usage": {"input_tokens": 700}}
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    with open(sys.argv[1], "w") as fh:
        fh.write(str(server.server_address[1]))
    server.serve_forever()
