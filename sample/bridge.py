import threading,time
DOC="""<!doctype html><html lang="zh"><meta charset="utf-8"><title>外部灯台</title><h1>排练灯台</h1>
<p>另开一个或两个阅读器窗口。从空场开始，在这里放出前半场和后半场。</p>
<form method="post"><button formaction="/desk/reset?mode=A">空场A</button><button formaction="/desk/reset?mode=B">空场B</button>
<button formaction="/desk/release?end=3">前三灯</button><button formaction="/desk/release?end=6">后续三灯</button></form>
<p><a href="/desk/log">本场实灯记录</a></p></html>"""
COND=threading.Condition()
CUES=["白场","侧台","读本","合门","渡桥","谢幕"]
released=0
mode="A"
polls=0
fired=[]
attempts={}
def route(h,path,q):
    global released,mode,polls
    if not path.startswith("/desk"):return False
    status=200;data=None
    if path in ("/desk","/desk/"):
        h.send_bytes(DOC.encode(),"text/html; charset=utf-8");return True
    with COND:
        if path=="/desk/reset" and h.command=="POST":
            released=0;mode=q.get("mode","A");polls=0;fired.clear();attempts.clear();COND.notify_all()
        elif path=="/desk/release" and h.command=="POST" and q.get("end") in ("3","6"):
            released=max(released,int(q["end"]));COND.notify_all()
        elif path=="/desk/queue" and h.command=="GET":
            try:after=int(q.get("after","0"))
            except ValueError:after=-1
            if not 0<=after<=6:status=400;data={"status":"invalid"}
            else:
                polls+=1
                if q.get("wait")=="1" and released<=after:COND.wait_for(lambda:released>after,timeout=8)
                data=[{"id":i+1,"lamp":CUES[i]} for i in range(after,released)]
        elif path=="/desk/fire" and h.command=="POST":
            try:i=int(q.get("id","0"))
            except ValueError:i=0
            if not 1<=i<=released:status=400;data={"status":"invalid"}
            else:
                attempt=attempts.get(i,0)+1;attempts[i]=attempt
                failed=i in (3,4) and attempt==1
                accepted=not failed or i==(3 if mode=="A" else 4)
                if accepted:fired.append({"id":i,"lamp":CUES[i-1]})
                if failed:status=503
                data={"state":"unknown" if failed else "received"}
        elif path=="/desk/receipt" and h.command=="GET":
            data={"seen":[row["id"] for row in fired]}
        elif path=="/desk/log" and h.command=="GET":
            data={"queue_requests":polls,"lights":list(fired),"released":released}
        else:status=404;data={"status":"unavailable"}
    if data is None:h.send_bytes(DOC.encode(),"text/html; charset=utf-8")
    else:h.obj(data,status)
    return True
