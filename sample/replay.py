"""Local source rolls and a passive replay of the recorded browser output."""
import argparse, json, mimetypes, threading, uuid, hashlib
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, unquote
def server(root,port=0):
 root=Path(root).resolve(); store={};air={};lock=threading.Lock()
 class Handler(BaseHTTPRequestHandler):
  def log_message(self,*args):pass
  def reply(self,status,mime,data):
   self.send_response(status);self.send_header('Content-Type',mime);self.send_header('Content-Length',str(len(data)));self.send_header('Cache-Control','no-store');self.send_header('Access-Control-Allow-Origin','*');self.send_header('Access-Control-Allow-Methods','GET, POST, OPTIONS');self.send_header('Access-Control-Allow-Headers','Content-Type, X-Replay-Session');self.end_headers()
   if self.command!='OPTIONS':self.wfile.write(data)
  def do_OPTIONS(self):self.reply(200,'text/plain',b'')
  def do_GET(self):
   path=unquote(urlsplit(self.path).path);key=self.headers.get('X-Replay-Session','default')
   if path in ('/air/A','/air/B'):
    dp=root/path[-1]/'input.json'
    if not dp.is_file():return self.reply(404,'text/plain',b'')
    d=json.loads(dp.read_bytes())
    if 'phases' not in d:return self.reply(404,'text/plain',b'')
    token=uuid.uuid4().hex;rolls=[root/path[-1]/v for v in d['phases']]
    with lock:air[token]=[rolls,1,[]]
    return self.reply(200,'application/json',json.dumps(dict(session=token,cut=0,input=json.loads(rolls[0].read_bytes()))).encode())
   if path.startswith('/air/receipt/'):
    with lock:
     s=air.get(path.rsplit('/',1)[-1]); rec=[] if s is None else [[len(b),hashlib.sha256(b).hexdigest()] for b in s[2]]
    return self.reply(404 if s is None else 200,'application/json',json.dumps(rec).encode())
   if path=='/wire':
    with lock:data=store.get((key,'last'),b'')
    return self.reply(200,'application/octet-stream',data)
   if path=='/meters':
    with lock:res={k:v for (name,k),v in store.items() if name==key and k in ('reads','bytes','posted')}
    return self.reply(200,'application/json',json.dumps(res).encode())
   p=(root/path.lstrip('/')).resolve()
   if not p.is_relative_to(root):return self.reply(404,'text/plain',b'')
   if p.is_dir():p=p/'index.html'
   if not p.is_file():return self.reply(404,'text/plain',b'')
   data=p.read_bytes()
   if path.startswith(('/A/','/B/')):
    with lock:
     store[key,'reads']=store.get((key,'reads'),0)+1
     store[key,'bytes']=store.get((key,'bytes'),0)+len(data)
   self.reply(200,mimetypes.guess_type(str(p))[0] or 'application/octet-stream',data)
  def do_POST(self):
   path=urlsplit(self.path).path;key=self.headers.get('X-Replay-Session','default');data=self.rfile.read(int(self.headers.get('Content-Length',0)))
   if path.startswith('/air/next/'):
    with lock:
     s=air.get(path.rsplit('/',1)[-1])
     if s is None or len(s[2])>=len(s[0]):return self.reply(409,'text/plain',b'closed')
     s[2].append(data);store.setdefault((key,'posted'),[]).append(len(data));ix=s[1];s[1]+=1
     ans=dict(done=True) if ix>=len(s[0]) else dict(cut=ix,input=json.loads(s[0][ix].read_bytes()))
    return self.reply(200,'application/json',json.dumps(ans).encode())
   if path=='/reset':
    with lock:
     for k in list(store):
      if k[0]==key:del store[k]
   elif path=='/wire':
    with lock:
     store[key,'last']=data;store.setdefault((key,'posted'),[]).append(len(data))
   else:return self.reply(404,'text/plain',b'')
   self.reply(200,'text/plain',b'ok')
 return ThreadingHTTPServer(('127.0.0.1',port),Handler)
if __name__=='__main__':
 ap=argparse.ArgumentParser();ap.add_argument('--port',type=int,default=0);args=ap.parse_args();sv=server(Path(__file__).parent,args.port)
 print('http://127.0.0.1:'+str(sv.server_port)+'/',flush=True)
 try:sv.serve_forever()
 except KeyboardInterrupt:pass
 finally:sv.server_close()

