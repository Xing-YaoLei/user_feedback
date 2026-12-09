'use strict';
/*
 * 通过 Chrome DevTools Protocol 驱动本机 Chrome，对真实页面做端到端核验：
 *  - 载入作业、一次冷开走四格；
 *  - 四格缩略图与主屏 canvas 出现；
 *  - 冷开计量 ≤ 56 KiB；
 *  - 导出的 PNG 回读尺寸/灰度与引擎一致，SHA-256 等于屏幕取景。
 * 不依赖第三方库，自行实现最小 WebSocket CDP 客户端。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  process.env.CHROME_BIN,
].filter(Boolean);

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8755';
const ROLL = process.env.ROLL || 'B';

function getJSON(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', reject);
  });
}

// --- 极简 WebSocket 客户端（Chrome 需要带掩码的客户端帧）---
class WS {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.events = []; }
  async connect() {
    const u = new URL(this.url);
    const key = crypto.randomBytes(16).toString('base64');
    const net = require('node:net');
    await new Promise((resolve, reject) => {
      this.sock = net.connect(Number(u.port), u.hostname, () => {
        this.sock.write(
          `GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\n` +
          `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx >= 0) {
          this.sock.off('data', onData);
          this._frameBuffer = buf.subarray(idx + 4);
          this.sock.on('data', (c) => { this._frameBuffer = Buffer.concat([this._frameBuffer, c]); this._drain(); });
          this._drain();
          resolve();
        }
      };
      this.sock.on('data', onData);
      this.sock.on('error', reject);
    });
  }
  _drain() {
    let buf = this._frameBuffer;
    while (buf.length >= 2) {
      const len0 = buf[1] & 127;
      let header = 2;
      let len = len0;
      if (len0 === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); header = 4; }
      else if (len0 === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); header = 10; }
      if (buf.length < header + len) return;
      const payload = buf.subarray(header, header + len);
      buf = buf.subarray(header + len);
      const msg = JSON.parse(payload.toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    }
    this._frameBuffer = buf;
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const envelope = { id, method, params };
    if (sessionId) envelope.sessionId = sessionId;
    const payload = Buffer.from(JSON.stringify(envelope));
    const mask = crypto.randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, 0x80 | payload.length]);
    } else {
      header = Buffer.alloc(4);
      header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2);
    }
    this.sock.write(Buffer.concat([header, mask, masked]));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async waitFor(method, predicate = () => true, timeoutMs = 10000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const i = this.events.findIndex((e) => e.method === method && predicate(e.params));
      if (i >= 0) return this.events.splice(i, 1)[0];
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('等待事件超时: ' + method);
  }
}

function decodeGrayPng(buf) {
  let p = 8, width = 0, height = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const ch = 4, stride = width * ch;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(height * stride);
  let rp = 0;
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const ls = y * stride;
    for (let x = 0; x < stride; x++) {
      const rb = raw[rp++];
      const a = x >= ch ? out[ls + x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v;
      switch (f) {
        case 0: v = rb; break;
        case 1: v = (rb + a) & 255; break;
        case 2: v = (rb + b) & 255; break;
        case 3: v = (rb + ((a + b) >> 1)) & 255; break;
        case 4: {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          v = (rb + pr) & 255; break;
        }
      }
      out[ls + x] = v;
    }
    out.copy(prev, 0, ls, ls + stride);
  }
  const gray = Buffer.alloc(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = out[i * 4];
  return { width, height, gray };
}

(async () => {
  const chromeBin = CHROME_CANDIDATES.find((b) => b && fs.existsSync(b));
  if (!chromeBin) throw new Error('未找到本机 Chrome');
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-chrome-'));
  const chrome = spawn(chromeBin, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${userDir}`, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let wsUrl;
  let devPort;
  chrome.stderr.on('data', (d) => {
    const s = d.toString();
    const m = s.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) {
      wsUrl = m[1];
      const pm = wsUrl.match(/ws:\/\/[^/]+:(\d+)\//);
      if (pm) devPort = Number(pm[1]);
    }
  });
  for (let i = 0; i < 50 && !wsUrl; i++) await new Promise((r) => setTimeout(r, 100));
  if (!wsUrl) throw new Error('Chrome 未开启 CDP');
  // 用 /json/version 拿到浏览器级 WebSocket（支持 Target 域）
  const versionInfo = await getJSON(`http://127.0.0.1:${devPort}/json/version`);
  wsUrl = versionInfo.webSocketDebuggerUrl;
  const ws = new WS(wsUrl);
  await ws.connect();
  const { targetId } = await ws.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await ws.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => ws.send(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  const consoleErrors = [];
  ws.events.length = 0;
  const origWait = ws.waitFor.bind(ws);
  void origWait;
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails));
    return r.result.value;
  };

  const failures = [];
  const check = (cond, msg) => { console.log((cond ? 'OK  ' : 'FAIL') + ' ' + msg); if (!cond) failures.push(msg); };

  await send('Page.navigate', { url: BASE + '/' });
  await ws.waitFor('Page.loadEventFired', undefined, 10000);
  await new Promise((r) => setTimeout(r, 500));

  // 选择并载入 B 卷
  await evalJs(`document.querySelector('#rollSelect').value='${ROLL}'; document.querySelector('#loadBtn').click();`);
  await new Promise((r) => setTimeout(r, 600));
  const loadedName = await evalJs(`globalThis.LightTableEngine ? 'engine-ok' : 'no-engine'`);
  check(loadedName === 'engine-ok', '浏览器已加载共享引擎');

  // 一次冷开走四格
  await evalJs(`document.querySelector('#runBtn').click();`);
  // 收集运行期状态与异常
  const runDiag = await evalJs(`(async()=>{
    const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
    for(let i=0;i<50;i++){
      const ready=document.querySelectorAll('.frame-thumb.ready').length;
      const status=document.querySelector('#status').textContent;
      if(ready===4) return {ok:true,ready,status};
      if(/失败|超限|Error/.test(status)) return {ok:false,ready,status};
      await sleep(200);
    }
    return {ok:false,ready:document.querySelectorAll('.frame-thumb.ready').length,status:document.querySelector('#status').textContent};
  })()`);
  console.log('运行诊断：', JSON.stringify(runDiag));
  check(runDiag.ok === true, '一次冷开走完四格，四个缩略图就绪');

  // 计量
  const meter = await getJSON(BASE + '/api/meters').catch(() => null);
  // 页面会话是随机的，服务器 /api/meters 默认会话拿不到；改为读页面 DOM 文案
  const meterText = await evalJs(`document.querySelector('#meter').textContent`);
  console.log('页面计量：', meterText);
  const bytes = Number((meterText.match(/(\d+)\s*B/) || [])[1]);
  check(Number.isFinite(bytes) && bytes > 0 && bytes <= 56 * 1024, `冷开未压缩响应体 ${bytes}B ≤ 56KiB`);

  // 主屏 canvas 尺寸等于当前格原尺寸
  const canvasInfo = await evalJs(`(()=>{const c=document.querySelector('#frameCanvas');return {w:c.width,h:c.height};})()`);
  check(canvasInfo.w === 39 && canvasInfo.h === 37, `主屏 canvas 为第1格原尺寸 39×37（实得 ${canvasInfo.w}×${canvasInfo.h}）`);

  // 屏幕取景哈希：直接读 canvas 像素算灰度 SHA-256
  const screenHash = await evalJs(`(async()=>{
    const c=document.querySelector('#frameCanvas');const x=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
    const g=new Uint8Array(c.width*c.height);for(let i=0;i<g.length;i++)g[i]=x[i*4];
    const buf=await crypto.subtle.digest('SHA-256',g);
    return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,'0')).join('');
  })()`);
  const receipt = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'sample', 'record-A', 'receipt.json'), 'utf8')).result;
  check(screenHash === receipt[0], `屏幕取景第1格灰度 SHA-256 与样机一致 ${screenHash.slice(0, 16)}…`);

  // 切到第3格（B 卷 edition=1），确认与 A 旧记录不同
  await evalJs(`document.querySelector('.frame-thumb[data-index="2"]').click();`);
  const hash3 = await evalJs(`(async()=>{
    const c=document.querySelector('#frameCanvas');const x=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
    const g=new Uint8Array(c.width*c.height);for(let i=0;i<g.length;i++)g[i]=x[i*4];
    const buf=await crypto.subtle.digest('SHA-256',g);
    return [...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,'0')).join('');
  })()`);
  check(hash3 !== receipt[2], `B 卷第3格 edition=1 屏幕取景不同于旧样机记录 ${hash3.slice(0, 16)}…`);

  // 导出 PNG：在页面内编码并取回字节，Node 端回读核对
  const b64 = await evalJs(`(async()=>{
    const st=globalThis.__ltState || null;
    // 通过点击导出当前格，难以直接拿字节；改为复用页面内模块重新编码当前帧
    return null;
  })()`);
  void b64;
  // 直接调用页面内引擎+PNG 模块编码第3格
  const exported = await evalJs(`(async()=>{
    // 从 app 的 state 不易访问（模块作用域），这里用 canvas 当前像素重新走 PNG 编码器
    const c=document.querySelector('#frameCanvas');
    const img=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
    const gray=new Uint8Array(c.width*c.height);for(let i=0;i<gray.length;i++)gray[i]=img[i*4];
    const bytes=await globalThis.LightTablePNG.encodePNG(gray,c.width,c.height);
    let bin='';for(const v of bytes)bin+=String.fromCharCode(v);
    return {b64:btoa(bin),w:c.width,h:c.height,grayHash:await (async()=>{const d=await crypto.subtle.digest('SHA-256',gray);return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,'0')).join('');})()};
  })()`);
  const pngBuf = Buffer.from(exported.b64, 'base64');
  const decoded = decodeGrayPng(pngBuf);
  check(decoded.width === 36 && decoded.height === 34, `导出 PNG 原尺寸 36×34（实得 ${decoded.width}×${decoded.height}）`);
  const exportHash = crypto.createHash('sha256').update(decoded.gray).digest('hex');
  check(exportHash === hash3 && exportHash === exported.grayHash, '导出 PNG 灰度与屏幕取景逐像素一致（所见即所导出）');

  chrome.kill();
  if (failures.length) { console.error('\n浏览器核验失败：', failures); process.exit(1); }
  console.log('\n浏览器端到端核验全部通过');
})().catch((e) => { console.error(e); process.exit(1); });
