"""Serve the supplied two-channel exhibition recording on loopback using Python 3."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
RECORDINGS = ROOT / "recordings"
TAPE = json.loads((ROOT / "playback.json").read_text(encoding="utf-8"))
STAGE = "first"
LOCK = threading.Lock()
PANEL = """<!doctype html><html lang="zh"><meta charset="utf-8"><title>演练时段</title>
<h1>航道简报演练</h1><p>保留已打开的阅读页，在此切换时段。</p><form method="post">
<button formaction="/stage/first">第一版</button><button formaction="/stage/overlap">交叠发布</button>
<button formaction="/stage/second">第二版结束交叠</button></form>"""

class Player(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send_body(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def unavailable(self, status=404):
        self.send_body(status, b"Unavailable", "text/plain")

    def panel(self):
        with LOCK:
            stage = STAGE
        self.send_body(200,(PANEL+"<p>"+stage+"</p></html>").encode(), "text/html; charset=utf-8")

    def do_POST(self):
        global STAGE
        parts = urlsplit(self.path).path.split("/")
        origin = self.headers.get("Origin")
        if self.server.channel != "internal" or len(parts) != 3 or parts[1] != "stage" or parts[2] not in TAPE["stages"]:
            return self.unavailable()
        if origin and origin != "http://127.0.0.1:"+str(self.server.server_port):
            return self.unavailable()
        with LOCK:
            STAGE = parts[2]
        self.panel()

    def do_GET(self):
        path = urlsplit(self.path).path
        channel = self.server.channel
        if channel == "internal":
            if path == "/":
                return self.panel()
            if self.headers.get("X-Replay-Ticket") != "local-exhibit":
                return self.unavailable(403)
        delay = TAPE["transit_ms"].get(path, 0)
        if delay:
            time.sleep(delay / 1000)
        with LOCK:
            row = TAPE["stages"][STAGE][channel].get(path)
        if row is None:
            return self.unavailable()
        name, mime = row
        data = (RECORDINGS / name).resolve()
        if RECORDINGS not in data.parents or not data.is_file():
            return self.unavailable()
        self.send_body(200, data.read_bytes(), mime)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8215)
    parser.add_argument("--internal-port", type=int, default=9215)
    options = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1",options.port), Player) as public, ThreadingHTTPServer(("127.0.0.1",options.internal_port), Player) as internal:
        public.channel = "public"
        internal.channel = "internal"
        thread = threading.Thread(target=internal.serve_forever, daemon=True)
        thread.start()
        print(json.dumps({channel:"http://127.0.0.1:"+str(server.server_port)+"/" for channel,server in [("public",public),("internal",internal)]}), flush=True)
        try:
            public.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            internal.shutdown()

if __name__ == "__main__":
    main()
