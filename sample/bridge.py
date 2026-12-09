from pathlib import Path
from threading import Lock
ROOT=Path(__file__).resolve().parent
LOCK=Lock();held=False
CONTROL="""<!doctype html><html lang="zh"><meta charset="utf-8"><title>校准台资料柜</title><h1>校准台资料柜</h1>
<form method="post"><button formaction="/kit/hold">暂存棱镜组资料</button><button formaction="/kit/open">归还全部资料</button></form></html>"""
def route(h,path,q):
    global held
    if not path.startswith("/kit"):return False
    if path in ("/kit","/kit/"):
        h.send_bytes(CONTROL.encode(),"text/html; charset=utf-8");return True
    if h.command=="POST" and path in ("/kit/hold","/kit/open"):
        with LOCK:held=path.endswith("hold")
        h.send_bytes(CONTROL.encode(),"text/html; charset=utf-8");return True
    if h.command=="GET" and path in ["/kit/map/"+x for x in ("ruler","prism","dial")]:
        unit=path.split("/")[-1]
        with LOCK:blocked=held and unit=="prism"
        if blocked:h.obj({"state":"外借"},503)
        else:h.send_bytes((ROOT/"maps"/(unit+".map")).read_bytes(),"application/json")
        return True
    h.obj({"state":"unavailable"},404);return True
