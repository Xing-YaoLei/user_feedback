from pathlib import Path
import threading
CAP=(Path(__file__).parent/"capture.bin").read_bytes()
LOCK=threading.Lock()
READS=[]
def route(h,path,q):
    if path=="/bench/counters":
        with LOCK: rows=list(READS)
        h.obj({"reads":len(rows),"body_bytes":sum(rows)});return True
    if path!="/bench/slice":return False
    try: requested=int(q["at"]);length=int(q["size"]);mode=q["tape"]
    except (KeyError,ValueError):h.obj({"status":"invalid"},400);return True
    if mode not in ("direct","drum") or not 0<=requested<len(CAP) or not 1<=length<=65536:
        h.obj({"status":"out-of-recording"},416);return True
    start=requested if mode=="direct" else requested//32*32
    end=min(len(CAP),requested+length, start+(65536 if mode=="direct" else 1192+(start//32%7)*32))
    body=CAP[start:end]
    with LOCK:READS.append(len(body))
    h.send_bytes(body,headers={"X-Tape-Origin":start});return True
