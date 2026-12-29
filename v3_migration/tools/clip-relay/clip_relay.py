#!/usr/bin/env python3
"""
T2AutoTron Desktop Clip Relay
=============================
Serves agent-authored graph fragments (clips) from a local folder to the
Pi's T2AutoTron add-on. The Pi polls this relay and stores valid clips in
its own tray; pasting into a graph is always a manual, editor-side action.

Stdlib only — no pip installs. Token-protected (unlike the legacy T2Agent
server): every request must send the shared token as the X-Clip-Token
header. The same token goes in the add-on's clip_relay_token option.

Endpoints:
    GET  /status          -> {"ok": true, "clips": <count>}
    GET  /clips           -> {"clips": [{"name": ...}, ...]}
    GET  /clips/<name>    -> raw fragment JSON

Usage:
    python clip_relay.py [--port 5051] [--token SECRET] [--dir ./clips]
    CLIP_RELAY_TOKEN=SECRET python clip_relay.py

First run without a token generates one and writes it to
clip_relay_config.json next to this script — copy that token into the
add-on's clip_relay_token option.
"""

import argparse
import hashlib
import http.server
import json
import os
import secrets
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
CONFIG_FILE = SCRIPT_DIR / "clip_relay_config.json"
DEFAULT_PORT = 5051
DEFAULT_DIR = SCRIPT_DIR / "clips"


def load_or_create_token(cli_token):
    """Prefer --token / env, else reuse or generate a persisted token."""
    if cli_token:
        return cli_token
    env_token = os.environ.get("CLIP_RELAY_TOKEN", "").strip()
    if env_token:
        return env_token
    if CONFIG_FILE.exists():
        try:
            stored = json.loads(CONFIG_FILE.read_text(encoding="utf-8")).get("token", "")
            if stored:
                return stored
        except Exception:
            pass
    token = secrets.token_urlsafe(24)
    try:
        CONFIG_FILE.write_text(json.dumps({"token": token}, indent=2), encoding="utf-8")
        print(f"[clip-relay] Generated a new relay token and saved it to {CONFIG_FILE}")
        print(f"[clip-relay] Token: {token}")
        print("[clip-relay] Copy this token into the T2AutoTron add-on option: clip_relay_token")
    except Exception as exc:  # pragma: no cover - filesystem error path
        print(f"[clip-relay] WARNING: could not persist token ({exc}); token is {token}", file=sys.stderr)
    return token


class RelayHandler(http.server.BaseHTTPRequestHandler):
    token = ""
    clips_dir = DEFAULT_DIR

    def log_message(self, fmt, *args):
        print(f"[{time.strftime('%H:%M:%S')}] {self.address_string()} {fmt % args}")

    def _authorized(self):
        return self.headers.get("X-Clip-Token", "") == self.token

    def _send_json(self, data, status=200):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, data, status=200, content_type="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if not self._authorized():
            self._send_json({"error": "unauthorized"}, 401)
            return

        if path == "/status":
            self._send_json({"ok": True, "clips": len(self._clip_files())})
            return

        if path == "/clips":
            self._send_json({"clips": [{"name": f.name} for f in self._clip_files()]})
            return

        if path.startswith("/clips/"):
            name = path[len("/clips/"):]
            if "/" in name or "\\" in name or name in ("", ".", ".."):
                self._send_json({"error": "bad clip name"}, 400)
                return
            candidate = (self.clips_dir / name).resolve()
            if self.clips_dir.resolve() not in candidate.parents or not candidate.is_file():
                self._send_json({"error": "clip not found"}, 404)
                return
            try:
                # Validate it parses as JSON before handing it out.
                json.loads(candidate.read_text(encoding="utf-8"))
            except Exception:
                self._send_json({"error": "clip is not valid JSON"}, 422)
                return
            self._send_bytes(candidate.read_bytes())
            return

        self._send_json({"error": "not found"}, 404)

    def do_POST(self):
        self._send_json({"error": "method not allowed"}, 405)

    @classmethod
    def _clip_files(cls):
        if not cls.clips_dir.is_dir():
            return []
        return sorted(
            (p for p in cls.clips_dir.iterdir() if p.is_file() and p.suffix == ".json"),
            key=lambda p: p.name,
        )


def main():
    parser = argparse.ArgumentParser(description="T2AutoTron desktop clip relay")
    parser.add_argument("--port", type=int, default=int(os.environ.get("CLIP_RELAY_PORT", DEFAULT_PORT)))
    parser.add_argument("--token", default="")
    parser.add_argument("--dir", default=str(os.environ.get("CLIP_RELAY_DIR", DEFAULT_DIR)))
    args = parser.parse_args()

    RelayHandler.token = load_or_create_token(args.token)
    RelayHandler.clips_dir = Path(args.dir)
    RelayHandler.clips_dir.mkdir(parents=True, exist_ok=True)

    server = http.server.ThreadingHTTPServer(("0.0.0.0", args.port), RelayHandler)
    print("=" * 60)
    print("  T2AutoTron Clip Relay")
    print(f"  Listening on http://0.0.0.0:{args.port}  (token-protected)")
    print(f"  Clips folder: {RelayHandler.clips_dir}")
    print("  Put agent-authored fragment .json files in that folder.")
    print("=" * 60)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nClip relay stopped.")


if __name__ == "__main__":
    main()
