"""Run the supplied local recording. Python 3, standard library."""
import argparse
import json
import mimetypes
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent / "site"
CONFIG = json.loads((ROOT / "case.json").read_text(encoding="utf-8"))
PROFILE_FILE = ROOT / "playback.json"
PROFILES = json.loads(PROFILE_FILE.read_text(encoding="utf-8")) if PROFILE_FILE.is_file() else {}
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:; font-src 'self'; frame-src 'self' about:; object-src 'none'; base-uri 'none'")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        request = urlsplit(self.path)
        name = unquote(request.path).lstrip("/") or "index.html"
        parts = name.split("/")
        profile = None
        if parts[0] == "feed":
            if len(parts) < 4 or parts[1] not in PROFILES or parts[2] not in ("media", "data"):
                self.send_error(404)
                return
            profile = PROFILES[parts[1]]
            name = "/".join(parts[2:])
        root = ROOT if name.split("/",1)[0] in ("media", "data") else self.server.site_root
        path = (root / name).resolve()
        if root not in path.parents or not path.is_file():
            self.send_error(404)
            return
        delay = profile.get(name,profile.get(path.suffix,0)) if profile is not None else 0
        time.sleep(max(0, min(delay, 1500)) / 1000)
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mimetypes.guess_type(path.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Timing-Allow-Origin", "*")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=CONFIG["port"])
    parser.add_argument("--site", type=Path, default=ROOT, help="optional document root for a separate local page")
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", options.port), Handler) as server:
        server.site_root = options.site.resolve()
        print("http://127.0.0.1:" + str(server.server_port) + "/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
