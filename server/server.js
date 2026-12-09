// Local static server for the scheduling console and the sample source rolls.
// Metering: responses under /A/ and /B/ count as uncompressed source bytes,
// mirroring the sample replay contract (every read is a separate cold open).
const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const ROOT = path.resolve(__dirname, "..");
const APP_DIR = path.join(ROOT, "app");
const SAMPLE_DIR = path.join(ROOT, "sample");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const meters = new Map(); // session -> {reads, bytes}

function meterFor(session) {
  if (!meters.has(session)) meters.set(session, { reads: 0, bytes: 0 });
  return meters.get(session);
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors());
    return res.end();
  }
  if (req.method !== "GET") {
    res.writeHead(405);
    return res.end("method not allowed");
  }
  const url = new URL(req.url, "http://127.0.0.1");
  const pathname = decodeURIComponent(url.pathname);

  if (pathname === "/meters") {
    const session = req.headers["x-replay-session"] || "default";
    const body = JSON.stringify(meterFor(session));
    res.writeHead(200, { "Content-Type": "application/json", ...cors() });
    return res.end(body);
  }

  // App assets at /, sample originals under /A /B (served read-only from sample/).
  let filePath;
  let isSource = false;
  if (pathname.startsWith("/A/") || pathname.startsWith("/B/")) {
    filePath = path.join(SAMPLE_DIR, pathname);
    isSource = true;
  } else if (pathname === "/" || pathname === "/index.html") {
    filePath = path.join(APP_DIR, "index.html");
  } else {
    filePath = path.join(APP_DIR, pathname.replace(/^\/+/, ""));
  }

  const resolved = path.resolve(filePath);
  const allowedRoot = isSource ? SAMPLE_DIR : APP_DIR;
  if (!resolved.startsWith(allowedRoot + path.sep) && resolved !== allowedRoot) {
    res.writeHead(403);
    return res.end("forbidden");
  }

  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...cors() });
      return res.end("not found: " + pathname);
    }
    fs.readFile(resolved, (e, data) => {
      if (e) {
        res.writeHead(500);
        return res.end("read error");
      }
      if (isSource) {
        const session = req.headers["x-replay-session"] || "default";
        const m = meterFor(session);
        m.reads += 1;
        m.bytes += data.length;
      }
      res.writeHead(200, {
        "Content-Type": MIME[path.extname(resolved)] || "application/octet-stream",
        "Content-Length": data.length,
        "Cache-Control": "no-store",
        ...cors(),
      });
      res.end(data);
    });
  });
});

function cors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Replay-Session",
  };
}

const port = parsePort(process.argv);
server.listen(port, "127.0.0.1", () => {
  const actual = server.address().port;
  console.log(`双机观测排片台: http://127.0.0.1:${actual}/`);
  console.log(`原件源站 A: http://127.0.0.1:${actual}/A/input.json`);
  console.log(`原件源站 B: http://127.0.0.1:${actual}/B/input.json`);
});

function parsePort(argv) {
  const i = argv.indexOf("--port");
  if (i >= 0 && argv[i + 1]) return parseInt(argv[i + 1], 10);
  return 0;
}
