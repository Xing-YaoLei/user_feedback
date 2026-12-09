/*
 * 本地读片台服务（零依赖，Node 内置 http/fs/crypto）。
 *
 * 原件口语义（对照 sample/replay.py 与 说明.md）：
 *  - 只做静态原件分发：/<dataRoot>/<roll>/input.json 与 .../plate/*.bin；
 *  - 每个 X-Replay-Session 独立计量，每次原件响应都按“未压缩正文”累计读取量，
 *    包含 input.json、重复读取；旧块（指纹不符的盘）同样占用额度；
 *  - Cache-Control: no-store，每次单独冷开，不做任何服务端缓存；
 *  - 每卷目录与读出的片体累计上限 QUOTA_BYTES（74 KiB = 75776 字节）。
 * 前端是纯静态页 public/，所有接片/指纹/渲染都在浏览器内完成。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const QUOTA_BYTES = 74 * 1024; // 75776
const DEFAULT_DATA_ROOT = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function createServer({ dataRoot = DEFAULT_DATA_ROOT, quotaBytes = QUOTA_BYTES } = {}) {
  const root = path.resolve(dataRoot);
  const sessions = new Map();
  const lock = {
    run(fn) { return fn(); }, // 单线程事件循环，Map 操作天然原子；保留接口便于阅读
  };

  function meter(key) {
    let m = sessions.get(key);
    if (!m) {
      m = { reads: 0, bytes: 0, bodies: [], resetAt: Date.now() };
      sessions.set(key, m);
    }
    return m;
  }

  function send(res, status, body, mime) {
    res.writeHead(status, {
      'Content-Type': mime || 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Replay-Session',
    });
    res.end(body);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = decodeURIComponent(url.pathname);
    const key = req.headers['x-replay-session'] || 'default';

    if (req.method === 'OPTIONS') return send(res, 200, Buffer.alloc(0), 'text/plain');

    if (req.method === 'POST' && p === '/reset') {
      sessions.delete(key);
      return send(res, 200, Buffer.from('ok'), 'text/plain');
    }
    if (req.method === 'GET' && p === '/meters') {
      const m = meter(key);
      return send(res, 200, Buffer.from(JSON.stringify({
        reads: m.reads, bytes: m.bytes, quotaBytes,
        remaining: Math.max(0, quotaBytes - m.bytes),
        overQuota: m.bytes > quotaBytes,
        bodies: m.bodies,
      })), 'application/json; charset=utf-8');
    }
    if (req.method === 'GET' && p === '/rolls') {
      let rolls = [];
      try {
        rolls = fs.readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'input.json')))
          .map((d) => d.name).sort();
      } catch { rolls = []; }
      return send(res, 200, Buffer.from(JSON.stringify(rolls)), 'application/json; charset=utf-8');
    }
    if (req.method === 'GET' && p === '/config') {
      return send(res, 200, Buffer.from(JSON.stringify({
        dataPrefix: '/' + path.basename(root), quotaBytes,
      })), 'application/json; charset=utf-8');
    }
    if (req.method !== 'GET') return send(res, 404, Buffer.from('not found'), 'text/plain');

    // 原件口：/<rootName>/<roll>/... 只允许落在 dataRoot 内。
    const rootName = path.basename(root);
    const prefix = '/' + rootName + '/';
    if (p === '/' + rootName || p.startsWith(prefix)) {
      const rel = p === '/' + rootName ? '' : p.slice(prefix.length);
      const fp = path.normalize(path.join(root, rel));
      if (!fp.startsWith(root + path.sep) && fp !== root) {
        return send(res, 404, Buffer.from('outside data root'), 'text/plain');
      }
      let stat;
      try { stat = fs.statSync(fp); } catch { return send(res, 404, Buffer.from('no such plate'), 'text/plain'); }
      if (stat.isDirectory()) return send(res, 404, Buffer.from('directory listing disabled'), 'text/plain');
      const body = fs.readFileSync(fp); // 每次冷开、不缓存
      const m = meter(key);
      m.reads += 1;
      m.bytes += body.length;
      m.bodies.push({ path: p, bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') });
      const ext = path.extname(fp).toLowerCase();
      return send(res, 200, body, MIME[ext] || 'application/octet-stream');
    }

    // 前端静态页（仅真实文件，目录穿越一律 404）
    let rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const fp = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!fp.startsWith(PUBLIC_DIR) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      return send(res, 404, Buffer.from('not found'), 'text/plain');
    }
    const body = fs.readFileSync(fp);
    const ext = path.extname(fp).toLowerCase();
    return send(res, 200, body, MIME[ext] || 'application/octet-stream');
  });

  server.quotaBytes = quotaBytes;
  server.dataRoot = root;
  server._sessions = sessions; // 测试检视用
  return server;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let port = 0;
  let dataRoot = DEFAULT_DATA_ROOT;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') port = Number(args[++i]);
    if (args[i] === '--data') dataRoot = path.resolve(args[++i]);
  }
  const sv = createServer({ dataRoot });
  sv.listen(port, '127.0.0.1', () => {
    console.log('http://127.0.0.1:' + sv.address().port + '/');
    console.log('data root: ' + sv.dataRoot + '  quota: ' + QUOTA_BYTES + ' bytes/roll-session');
  });
}

module.exports = { createServer, QUOTA_BYTES };
