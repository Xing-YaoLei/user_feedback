// Local plate-making workbench server (zero dependencies).
//   npm start -- --port 8123
// Serves the operable page from public/, the shared core from src/, the
// untouched sample rolls from sample/, and the generated standalone editions.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ROOT, ROLLS, normalizeRoll, buildEdition, writeDist } from './src/build.js';
import { verifyEdition } from './src/verify.js';

const PUBLIC_DIR = path.join(ROOT, 'public');
const SRC_DIR = path.join(ROOT, 'src');
const SAMPLE_DIR = path.join(ROOT, 'sample');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

function sendJson(res, status, obj, extra = {}) {
  const data = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(data);
}

function sendText(res, status, text, mime = 'text/plain; charset=utf-8', extra = {}) {
  const data = Buffer.from(text, 'utf8');
  res.writeHead(status, { 'Content-Type': mime, 'Content-Length': data.length, 'Cache-Control': 'no-store', ...extra });
  res.end(data);
}

async function serveFile(res, absPath, extraHeaders = {}) {
  const data = await readFile(absPath);
  const ext = path.extname(absPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(data);
}

// Resolve a URL path segment inside an allowed root, blocking traversal.
function resolveInside(baseDir, relPath) {
  const abs = path.resolve(baseDir, relPath);
  const base = path.resolve(baseDir);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendText(res, 405, 'method not allowed');
      }

      // --- Workbench page and its assets -------------------------------------
      if (pathname === '/' || pathname === '/index.html') {
        return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
      }
      if (pathname === '/app.js') {
        return serveFile(res, path.join(PUBLIC_DIR, 'app.js'));
      }
      if (pathname === '/styles.css') {
        return serveFile(res, path.join(PUBLIC_DIR, 'styles.css'));
      }
      if (pathname.startsWith('/src/')) {
        const rel = pathname.slice('/src/'.length);
        if (!/^[A-Za-z0-9._-]+\.js$/.test(rel)) return sendText(res, 404, 'not found');
        const abs = resolveInside(SRC_DIR, rel);
        if (!abs) return sendText(res, 403, 'forbidden');
        return serveFile(res, abs);
      }

      // --- Provided replay package (read-only original data) -----------------
      if (pathname.startsWith('/sample/')) {
        const rel = pathname.slice('/sample/'.length);
        const abs = resolveInside(SAMPLE_DIR, rel);
        if (!abs) return sendText(res, 403, 'forbidden');
        return serveFile(res, abs);
      }

      // --- JSON API ----------------------------------------------------------
      if (pathname === '/api/rolls') {
        const rolls = [];
        for (const key of Object.keys(ROLLS)) {
          const ed = await buildEdition(key);
          rolls.push({
            key,
            label: ed.spec.label,
            source: ed.spec.sourceRel.split(path.sep).join('/'),
            bytes: ed.bytes,
            limit: ed.report.limit,
            scaleCount: ed.report.scaleCount,
            rowCount: ed.report.rowCount,
            cabinetCount: ed.report.cabinetCount,
            ok: ed.report.ok,
          });
        }
        return sendJson(res, 200, { rolls });
      }

      if (pathname === '/api/source') {
        let key;
        try { key = normalizeRoll(url.searchParams.get('roll')); }
        catch { return sendJson(res, 400, { error: '未知卷别，仅支持 A / B' }); }
        return serveFile(res, path.join(ROOT, ROLLS[key].sourceRel));
      }

      if (pathname === '/api/edition') {
        let key;
        try { key = normalizeRoll(url.searchParams.get('roll')); }
        catch { return sendJson(res, 400, { error: '未知卷别，仅支持 A / B' }); }
        const ed = await buildEdition(key);
        return sendText(res, 200, ed.html, 'text/html; charset=utf-8', {
          'X-Edition-Roll': key,
          'X-Edition-Bytes': String(ed.bytes),
        });
      }

      if (pathname === '/api/verify') {
        let key;
        try { key = normalizeRoll(url.searchParams.get('roll')); }
        catch { return sendJson(res, 400, { error: '未知卷别，仅支持 A / B' }); }
        const ed = await buildEdition(key);
        // The reader matrix is large; the page only needs the check summary.
        const { reader, ...report } = ed.report;
        return sendJson(res, 200, { ...report, readerRowCount: reader?.cabinets.reduce((n, c) => n + c.rows.length, 0) ?? 0 });
      }

      // --- Standalone edition files at friendly paths ------------------------
      const editionMatch = /^\/edition\/([AB])\.html$/i.exec(pathname) || /^\/edition(-([ab]))?\.html$/i.exec(pathname);
      if (editionMatch) {
        const key = (editionMatch[1] || editionMatch[3] || 'A').toUpperCase();
        const ed = await buildEdition(key);
        const download = url.searchParams.get('download') === '1';
        const headers = download
          ? { 'Content-Disposition': `attachment; filename="edition-${key.toLowerCase()}.html"` }
          : {};
        return sendText(res, 200, ed.html, 'text/html; charset=utf-8', headers);
      }

      if (pathname === '/favicon.ico') return sendText(res, 204, '');
      return sendText(res, 404, 'not found');
    } catch (err) {
      if (err && err.code === 'ENOENT') return sendText(res, 404, 'not found');
      console.error('[server]', err);
      if (!res.headersSent) return sendJson(res, 500, { error: String(err?.message ?? err) });
      res.destroy();
    }
  });
}

function parseCliPort(argv) {
  const idx = argv.indexOf('--port');
  if (idx !== -1 && argv[idx + 1] !== undefined) {
    const n = Number.parseInt(argv[idx + 1], 10);
    if (Number.isFinite(n)) return n;
  }
  const eq = argv.find((a) => a.startsWith('--port='));
  if (eq) {
    const n = Number.parseInt(eq.slice('--port='.length), 10);
    if (Number.isFinite(n)) return n;
  }
  return Number.parseInt(process.env.PORT ?? '', 10) || 4173;
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  const port = parseCliPort(process.argv.slice(2));
  await writeDist().catch((err) => {
    console.warn('[server] 预生成 dist 失败（路由仍可即时制版）:', err.message);
  });
  const server = createServer();
  server.listen(port, '127.0.0.1', () => {
    const actual = server.address().port;
    console.log('格签制版页已启动: http://127.0.0.1:' + actual + '/');
    console.log('  A卷静态册: http://127.0.0.1:' + actual + '/edition/A.html');
    console.log('  B卷静态册: http://127.0.0.1:' + actual + '/edition/B.html');
    console.log('  按 Ctrl+C 停止');
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
