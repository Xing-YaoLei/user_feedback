"""Local recording player. Uses Python 3 and the standard library."""
import argparse
import json
import mimetypes
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = Path(__file__).resolve().parent
SITE = ROOT / "site"
try:
    import bridge
except ModuleNotFoundError as exc:
    if exc.name != "bridge":
        raise
    bridge = None

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass
    def send_bytes(self, data, mime="application/octet-stream", status=200, headers=None):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options","nosniff")
        for k,v in (headers or {}).items(): self.send_header(k,str(v))
        self.end_headers()
        try: self.wfile.write(data)
        except (BrokenPipeError,ConnectionResetError): pass
    def obj(self,data,status=200):
        self.send_bytes(json.dumps(data,ensure_ascii=False).encode(),"application/json; charset=utf-8",status)
    def process(self):
        req=urlsplit(self.path)
        path=unquote(req.path)
        query={k:v[-1] for k,v in parse_qs(req.query).items()}
        if self.command=="POST":
            origin=self.headers.get("Origin")
            if origin and origin!="http://"+self.headers.get("Host",""):
                return self.obj({"status":"unavailable"},403)
        if bridge and bridge.route(self,path,query):
            return
        if self.command!="GET":return self.obj({"status":"unavailable"},404)
        name=path.lstrip("/") or "index.html"
        root=SITE if name.split("/",1)[0] in ("input","record") else self.server.site_root
        file=(root/name).resolve()
        if root not in file.parents or not file.is_file():return self.obj({"status":"unavailable"},404)
        self.send_bytes(file.read_bytes(),mimetypes.guess_type(file.name)[0] or "application/octet-stream")
    def do_GET(self):self.process()
    def do_POST(self):self.process()

if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("--port",type=int,default=int((ROOT/"port.txt").read_text()))
    cli.add_argument("--site",type=Path,default=SITE,help="local static page used with the recorded inputs")
    args=cli.parse_args()
    with ThreadingHTTPServer(("127.0.0.1",args.port),Handler) as server:
        server.site_root=args.site.resolve()
        print("http://127.0.0.1:"+str(server.server_port)+"/",flush=True)
        try:server.serve_forever()
        except KeyboardInterrupt:pass
