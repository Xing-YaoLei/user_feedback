// PRO-213 本地收音台服务器（零依赖）。
//
// 同时承担两个角色：
//   1) 静态宿主：提供 public/ 下的 Chrome 收音台页面与 /lib/dsp.js；
//      并把随题 sample/ 原样以两种布局暴露（不修改样本）：
//        /A/input.json、/A/take/*.json、/B/...   —— 与 sample/replay.py 相同的卷目录布局
//        /sample/...                             —— 整个回放包（含 record-* 金标）
//   2) 播端 /air 协议（与 sample/replay.py 语义一致，并在回执里追加累计指纹）：
//        GET  /air/A | /air/B        开一场播次，返回 {session, cut:0, input:take0}
//        POST /air/next/:session     请求体即本封新增 PCM；响应为下一封 input，
//                                    第六封后响应带 done
//        GET  /air/receipt/:session  各封实际字节数与 sha256：[[bytes, hex], ...]
//
// 页面也可以把“源站地址”指向独立运行的 sample/replay.py（已带 CORS *）。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(here, '..');
export const DEFAULT_SAMPLE_DIR = path.join(PROJECT_ROOT, 'sample');
export const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Replay-Session',
    ...extra,
  };
}

function sendRaw(res, status, mime, data, extraHeaders = {}) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  res.writeHead(status, corsHeaders({
    'Content-Type': mime,
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  }));
  if (res.command !== 'OPTIONS' && res.method !== 'OPTIONS') res.end(body);
  else res.end();
}

function sendJson(res, status, obj) {
  sendRaw(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));
}

function readBody(req, limitBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function resolveInside(baseDir, relPath) {
  const base = path.resolve(baseDir);
  const target = path.resolve(base, relPath);
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** /air 会话存储。每个 token 对应一卷（A 或 B）的六封阶段文件。 */
class AirStore {
  constructor(sampleDir) {
    this.sampleDir = sampleDir;
    this.sessions = new Map();
  }

  open(band) {
    const bandDir = path.join(this.sampleDir, band);
    const headPath = path.join(bandDir, 'input.json');
    if (!isFile(headPath)) return { status: 404 };
    const head = JSON.parse(fs.readFileSync(headPath, 'utf8'));
    if (!Array.isArray(head.phases)) return { status: 404 };
    const rolls = head.phases.map((rel) => path.resolve(bandDir, rel));
    const token = crypto.randomUUID();
    this.sessions.set(token, {
      band,
      rolls,
      nextIndex: 1, // 与 replay.py 一致：首封 take0 已随 GET 返回，首个 POST 后返回 rolls[1]
      chunks: [],
      cumulative: Buffer.alloc(0),
    });
    const firstInput = JSON.parse(fs.readFileSync(rolls[0], 'utf8'));
    return { status: 200, body: { session: token, cut: 0, input: firstInput } };
  }

  async next(token, body) {
    const s = this.sessions.get(token);
    if (!s || s.chunks.length >= s.rolls.length) return { status: 409, text: 'closed' };

    const hash = crypto.createHash('sha256').update(body).digest('hex');
    s.chunks.push({ bytes: body.length, sha256: hash });
    s.cumulative = Buffer.concat([s.cumulative, body]);
    const cumSha256 = crypto.createHash('sha256').update(s.cumulative).digest('hex');

    const sealIndex = s.chunks.length - 1;
    const ix = s.nextIndex;
    s.nextIndex += 1;
    const receipt = { seal: sealIndex, bytes: body.length, sha256: hash, cumulativeSha256: cumSha256 };

    if (ix >= s.rolls.length) {
      return { status: 200, body: { done: true, receipt } };
    }
    const input = JSON.parse(fs.readFileSync(s.rolls[ix], 'utf8'));
    return { status: 200, body: { cut: ix, input, receipt } };
  }

  receipt(token) {
    const s = this.sessions.get(token);
    if (!s) return { status: 404 };
    return { status: 200, body: s.chunks.map((c) => [c.bytes, c.sha256]) };
  }
}

export function createServer(options = {}) {
  const sampleDir = options.sampleDir || DEFAULT_SAMPLE_DIR;
  const air = new AirStore(sampleDir);

  async function serveStatic(req, res, pathname) {
    // 路由到磁盘的候选根（顺序即优先级）。
    let file = null;
    if (pathname === '/' || pathname === '/index.html') {
      file = path.join(PUBLIC_DIR, 'index.html');
    } else if (pathname.startsWith('/lib/')) {
      file = resolveInside(here, pathname.slice('/lib/'.length));
    } else if (pathname.startsWith('/sample/')) {
      file = resolveInside(sampleDir, pathname.slice('/sample/'.length));
    } else if (pathname.startsWith('/A/') || pathname === '/A') {
      file = resolveInside(path.join(sampleDir, 'A'), pathname === '/A' ? 'input.json' : pathname.slice('/A/'.length));
    } else if (pathname.startsWith('/B/') || pathname === '/B') {
      file = resolveInside(path.join(sampleDir, 'B'), pathname === '/B' ? 'input.json' : pathname.slice('/B/'.length));
    } else {
      file = resolveInside(PUBLIC_DIR, pathname.slice(1));
    }

    if (!file) return sendRaw(res, 404, 'text/plain; charset=utf-8', 'not found');

    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return sendRaw(res, 404, 'text/plain; charset=utf-8', 'not found');
    }
    if (stat.isDirectory()) {
      file = path.join(file, 'index.html');
      try {
        stat = fs.statSync(file);
      } catch {
        return sendRaw(res, 404, 'text/plain; charset=utf-8', 'not found');
      }
    }
    if (!stat.isFile()) return sendRaw(res, 404, 'text/plain; charset=utf-8', 'not found');

    const ext = path.extname(file).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    const data = fs.readFileSync(file);
    res.writeHead(200, corsHeaders({
      'Content-Type': mime,
      'Content-Length': String(data.length),
      'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
    }));
    if (req.method !== 'OPTIONS') res.end(data);
    else res.end();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders());
        return res.end();
      }

      if (pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'pro213-two-band-radio-console', sampleDir });
      }

      if (req.method === 'GET' && (pathname === '/air/A' || pathname === '/air/B')) {
        const result = air.open(pathname.slice(-1));
        if (result.status === 404) return sendRaw(res, 404, 'text/plain; charset=utf-8', '');
        return sendJson(res, result.status, result.body);
      }

      let match = pathname.match(/^\/air\/next\/([^/]+)$/);
      if (match && req.method === 'POST') {
        const body = await readBody(req);
        const result = await air.next(match[1], body);
        if (result.text) return sendRaw(res, result.status, 'text/plain; charset=utf-8', result.text);
        return sendJson(res, result.status, result.body);
      }

      match = pathname.match(/^\/air\/receipt\/([^/]+)$/);
      if (match && req.method === 'GET') {
        const result = air.receipt(match[1]);
        if (result.status === 404) return sendRaw(res, 404, 'text/plain; charset=utf-8', '');
        return sendJson(res, result.status, result.body);
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        return await serveStatic(req, res, pathname);
      }

      return sendRaw(res, 404, 'text/plain; charset=utf-8', 'not found');
    } catch (err) {
      if (err && err.message === 'request body too large') {
        return sendRaw(res, 413, 'text/plain; charset=utf-8', 'body too large');
      }
      console.error('[server]', err);
      if (!res.headersSent) sendRaw(res, 500, 'text/plain; charset=utf-8', 'internal error');
      else res.end();
    }
  });

  return server;
}
