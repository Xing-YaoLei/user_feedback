// 本地核对页服务器（零第三方依赖）。
//
// 职责：
//  1. 提供 public/ 下的核对页与 src/core.js 共享核算引擎；
//  2. 以只读方式回放随题 sample/ 真实数据（A/B 两卷）与 fixtures/ 自造同格式新试印；
//  3. 复刻 sample/replay.py 的源站计量接口：X-Replay-Session 会话、
//     GET /meters、POST /reset、GET|POST /wire；
//     对卷原件口响应按未压缩正文计 reads/bytes（含 input.json 与重复读取）。
//
// 启动：npm start -- --port 4173   （或 node server.js --port 4173）

import http from 'node:http';
import { readFile, stat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const SRC_DIR = path.join(ROOT, 'src');
const SAMPLE_DIR = path.join(ROOT, 'sample');
const FIXTURES_DIR = path.join(ROOT, 'fixtures');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

// 被计量的“卷原件口”路径前缀（未压缩正文，逐次冷开单独计）。
const METER_PREFIXES = ['/sample/A/', '/sample/B/', '/fixtures/'];

function sessionKey(req) {
  return req.headers['x-replay-session'] || 'default';
}

function json(res, status, obj) {
  const data = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Replay-Session',
  });
  res.end(data);
}

/**
 * 创建回放/静态服务器。计量状态按会话组织，语义与 sample/replay.py 的
 * store[(session,kind)] 一致：reads/bytes 为计数，posted 为每次 /wire 载荷长度数组，
 * last 为最近一次 /wire 载荷。
 */
export function createServer() {
  const sessions = new Map();

  function sessionState(session) {
    let s = sessions.get(session);
    if (!s) {
      s = { reads: 0, bytes: 0, posted: [], last: Buffer.alloc(0) };
      sessions.set(session, s);
    }
    return s;
  }

  function meterAdd(session, bytes) {
    const s = sessionState(session);
    s.reads += 1;
    s.bytes += bytes;
  }

  async function serveFile(res, absPath, { meterSession = null, urlPath = '' } = {}) {
    let data;
    try {
      data = await readFile(absPath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(absPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(data);
    if (meterSession && METER_PREFIXES.some((p) => urlPath.startsWith(p))) {
      meterAdd(meterSession, data.length);
    }
  }

  /** 把 URL 路径映射到允许的磁盘文件；返回 null 表示越界或不存在。 */
  function resolveStatic(urlPath) {
    let rel = decodeURIComponent(urlPath.split('?')[0]);
    if (rel === '/') return { abs: path.join(PUBLIC_DIR, 'index.html'), meter: false };
    if (rel === '/app.js' || rel === '/styles.css' || rel === '/favicon.ico') {
      return { abs: path.join(PUBLIC_DIR, rel.replace(/^\//, '')), meter: false };
    }
    if (rel.startsWith('/src/')) {
      return { abs: path.join(SRC_DIR, rel.slice('/src/'.length)), meter: false };
    }
    if (rel.startsWith('/sample/')) {
      return { abs: path.join(SAMPLE_DIR, rel.slice('/sample/'.length)), meter: true };
    }
    if (rel.startsWith('/fixtures/')) {
      return { abs: path.join(FIXTURES_DIR, rel.slice('/fixtures/'.length)), meter: true };
    }
    return null;
  }

  async function listRolls() {
    const rolls = [];
    for (const [dir, urlPrefix, kind] of [
      [SAMPLE_DIR, '/sample', 'sample'],
      [FIXTURES_DIR, '/fixtures', 'fixture'],
    ]) {
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const inputPath = path.join(dir, ent.name, 'input.json');
        if (existsSync(inputPath)) {
          rolls.push({
            id: ent.name,
            kind,
            label: kind === 'sample'
              ? `${ent.name} 卷 · 随题真实录制（两轮 28 分件）`
              : `${ent.name} · 同格式自造新试印`,
            inputUrl: `${urlPrefix}/${ent.name}/input.json`,
            baseUrl: `${urlPrefix}/${ent.name}`,
          });
        }
      }
    }
    return rolls;
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const urlPath = url.pathname;
    const session = sessionKey(req);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Replay-Session',
      });
      return res.end();
    }

    // ---- 回放计量接口（与 sample/replay.py 同构）----
    if (urlPath === '/meters' && req.method === 'GET') {
      const s = sessions.get(session);
      if (!s) return json(res, 200, {});
      return json(res, 200, { reads: s.reads, bytes: s.bytes, posted: s.posted });
    }
    if (urlPath === '/reset' && req.method === 'POST') {
      sessions.delete(session);
      return json(res, 200, { ok: true });
    }
    if (urlPath === '/wire') {
      if (req.method === 'GET') {
        const data = sessions.get(session)?.last || Buffer.alloc(0);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': data.length,
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(data);
      }
      if (req.method === 'POST') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) { chunks.push(chunk); size += chunk.length; }
        const data = Buffer.concat(chunks, size);
        const s = sessionState(session);
        s.last = data;
        s.posted.push(data.length);
        return json(res, 200, { ok: true, bytes: data.length });
      }
    }

    // ---- 卷目录清单 ----
    if (urlPath === '/api/rolls' && req.method === 'GET') {
      return json(res, 200, { rolls: await listRolls() });
    }

    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('method not allowed');
    }

    // ---- 静态文件 ----
    const resolved = resolveStatic(urlPath);
    if (!resolved) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    // 防目录穿越：解析后的真实路径必须位于允许的根内
    const real = path.resolve(resolved.abs);
    const allowedRoots = [PUBLIC_DIR, SRC_DIR, SAMPLE_DIR, FIXTURES_DIR];
    if (!allowedRoots.some((rootDir) => real === rootDir || real.startsWith(rootDir + path.sep))) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('forbidden');
    }
    try {
      const st = await stat(real);
      if (st.isDirectory()) {
        return serveFile(res, path.join(real, 'index.html'), { meterSession: null });
      }
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    return serveFile(res, real, {
      meterSession: resolved.meter ? session : null,
      urlPath,
    });
  };

  return http.createServer(handler);
}

function parsePort(argv) {
  const idx = argv.indexOf('--port');
  if (idx !== -1 && argv[idx + 1] !== undefined) {
    const p = Number(argv[idx + 1]);
    if (Number.isInteger(p) && p >= 0 && p <= 65535) return p;
    throw new Error(`无效端口: ${argv[idx + 1]}`);
  }
  if (process.env.PORT) {
    const p = Number(process.env.PORT);
    if (Number.isInteger(p)) return p;
  }
  return 4173;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = parsePort(process.argv.slice(2));
  const server = createServer();
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`端口 ${port} 已被占用，请换一个端口：npm start -- --port <其他端口>`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const actual = server.address().port;
    console.log(`两轮试印核对页已启动: http://127.0.0.1:${actual}/`);
    console.log('随题回放数据: /sample/A/input.json 与 /sample/B/input.json');
    console.log('按 Ctrl+C 停止');
  });
}
