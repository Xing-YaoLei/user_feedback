'use strict';
/*
 * 本地看样台服务器。
 *  - 静态托管 src/public 下的浏览器页面；
 *  - /api/rolls 列出可载入的套色作业（取景单所在目录）；
 *  - /api/roll/<name>/input.json 与 /api/roll/<name>/<资源> 读取原件，
 *    原件口不压缩、每次单独冷开，并按会话用 X-Replay-Session 计量
 *    未压缩响应体字节（含 input.json、含重复读取），口径对齐 sample/replay.py。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function createServer({ publicDir, libDir, rollRoots, port = 0 } = {}) {
  const meters = new Map(); // session -> { reads, bytes, paths:Map }
  const getMeter = (session) => {
    if (!meters.has(session)) meters.set(session, { reads: 0, bytes: 0, paths: new Map() });
    return meters.get(session);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const session = req.headers['x-replay-session'] || 'default';
    const send = (status, type, data) => {
      res.writeHead(status, {
        'Content-Type': type,
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Replay-Session',
      });
      res.end(data);
    };
    if (req.method === 'OPTIONS') return send(204, 'text/plain', Buffer.alloc(0));

    const p = url.pathname;

    if (req.method === 'POST' && p === '/api/reset') {
      meters.delete(session);
      return send(200, 'application/json', Buffer.from('{"ok":true}'));
    }

    if (req.method === 'GET' && p === '/api/meters') {
      const m = getMeter(session);
      return send(200, 'application/json', Buffer.from(JSON.stringify({
        reads: m.reads,
        bytes: m.bytes,
        limit: 56 * 1024,
        paths: [...m.paths.entries()].map(([name, n]) => ({ name, bytes: n })),
      })));
    }

    if (req.method === 'GET' && p === '/api/rolls') {
      const list = rollRoots.map((root) => {
        const name = path.basename(root);
        const input = JSON.parse(fs.readFileSync(path.join(root, 'input.json'), 'utf8'));
        return {
          name,
          tiles: input.tiles.length,
          size: input.size,
          views: input.views.map((v) => ({ edition: v.edition, crop: v.crop })),
        };
      });
      return send(200, 'application/json', Buffer.from(JSON.stringify(list)));
    }

    // 原件口：/api/roll/<name>/...
    const match = p.match(/^\/api\/roll\/([^/]+)\/(.+)$/);
    if (req.method === 'GET' && match) {
      const name = decodeURIComponent(match[1]);
      const rel = decodeURIComponent(match[2]);
      const root = rollRoots.find((r) => path.basename(r) === name);
      if (!root) return send(404, 'text/plain', Buffer.from('未知作业: ' + name));
      const target = path.resolve(root, rel);
      if (!target.startsWith(path.resolve(root) + path.sep) && target !== path.resolve(root)) {
        return send(403, 'text/plain', Buffer.from('路径越界'));
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return send(404, 'text/plain', Buffer.from('资源不存在: ' + rel));
      }
      const data = fs.readFileSync(target); // 不压缩
      const m = getMeter(session);
      m.reads += 1;
      m.bytes += data.length;
      m.paths.set(rel, (m.paths.get(rel) || 0) + data.length);
      const ext = path.extname(target).toLowerCase();
      return send(200, MIME[ext] || 'application/octet-stream', data);
    }

    // 共享引擎库（浏览器与 Node 同一份合成/编码代码）
    if (req.method === 'GET' && p.startsWith('/lib/') && libDir) {
      const libFile = path.resolve(libDir, p.slice('/lib/'.length));
      if (libFile.startsWith(path.resolve(libDir) + path.sep) &&
          fs.existsSync(libFile) && fs.statSync(libFile).isFile()) {
        const data = fs.readFileSync(libFile);
        return send(200, MIME[path.extname(libFile).toLowerCase()] || 'application/octet-stream', data);
      }
      return send(404, 'text/plain', Buffer.from('lib not found'));
    }

    // 静态文件
    let file = path.join(publicDir, p === '/' ? 'index.html' : p);
    file = path.resolve(file);
    if (!file.startsWith(path.resolve(publicDir) + path.sep) && file !== path.resolve(publicDir)) {
      return send(403, 'text/plain', Buffer.from('路径越界'));
    }
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      const data = fs.readFileSync(file);
      const ext = path.extname(file).toLowerCase();
      return send(200, MIME[ext] || 'application/octet-stream', data);
    }
    return send(404, 'text/plain', Buffer.from('not found: ' + p));
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port, meters }));
  });
}

module.exports = { createServer };
