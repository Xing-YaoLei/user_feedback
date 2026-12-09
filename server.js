"use strict";

/*
 * 本地校读服务器（零依赖）。
 *
 * 路由：
 *  GET  /                 校读页（public/ 静态资源，no-store）
 *  GET  /api/input?roll=A 读取卷目 input.json（计入原件读取量）
 *  GET  /api/shard?roll=A&path=book/1.json  读取单个 shard（计入原件读取量）
 *  POST /api/reset        清空当前会话的计量
 *  GET  /api/meters       当前会话 { reads, bytes, posted }
 *
 * 原件口不压缩、每次单独响应，均按未压缩正文字节数计量；
 * 会话由请求头 X-Replay-Session 区分（缺省为 "default"），与 sample/replay.py 同义。
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DEFAULT_DATA_ROOT = path.join(ROOT, "sample");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
};

function createServer(dataRoot) {
  dataRoot = path.resolve(dataRoot || DEFAULT_DATA_ROOT);
  const meters = new Map(); // session -> {reads,bytes,posted}

  function session(key) {
    if (!meters.has(key)) meters.set(key, { reads: 0, bytes: 0, posted: 0 });
    return meters.get(key);
  }

  function send(res, status, body, contentType) {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
    res.writeHead(status, {
      "Content-Type": contentType || "application/octet-stream",
      "Content-Length": data.length,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Replay-Session",
    });
    res.end(data);
  }

  function sendJson(res, status, obj) {
    send(res, status, JSON.stringify(obj), MIME[".json"]);
  }

  // 仅放行安全的相对路径段，避免越出数据根。
  function safeJoin(base, rel) {
    const target = path.resolve(base, rel);
    if (target !== base && !target.startsWith(base + path.sep)) return null;
    return target;
  }

  function readOriginFile(req, res, absPath) {
    fs.readFile(absPath, (err, data) => {
      if (err) return send(res, 404, "not found", "text/plain; charset=utf-8");
      const m = session(req.headers["x-replay-session"] || "default");
      m.reads += 1;
      m.bytes += data.length; // 未压缩正文体
      send(res, 200, data, MIME[".json"]);
    });
  }

  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") return send(res, 200, "", "text/plain");
    const url = new URL(req.url, "http://127.0.0.1");
    const p = url.pathname;
    const key = req.headers["x-replay-session"] || "default";

    if (req.method === "POST" && p === "/api/reset") {
      meters.delete(key);
      return send(res, 200, "ok", "text/plain");
    }
    if (req.method === "GET" && p === "/api/meters") {
      return sendJson(res, 200, session(key));
    }

    if (req.method === "GET" && (p === "/api/input" || p === "/api/shard")) {
      const roll = url.searchParams.get("roll") || "";
      // 允许单段目录名与 "."（数据根本身）；拒绝 ".." 与路径分隔符，safeJoin 再兜底防越界。
      if (!/^[A-Za-z0-9_.-]+$/.test(roll) || roll.split("..").length > 1) {
        return sendJson(res, 400, { error: "bad roll" });
      }
      const rollDir = safeJoin(dataRoot, roll);
      if (!rollDir) return sendJson(res, 400, { error: "bad roll" });
      let rel;
      if (p === "/api/input") rel = "input.json";
      else {
        rel = url.searchParams.get("path") || "";
        if (!/^[A-Za-z0-9_./-]+\.json$/.test(rel) || rel.split("/").includes("..")) {
          return sendJson(res, 400, { error: "bad path" });
        }
      }
      const abs = safeJoin(rollDir, rel);
      if (!abs) return sendJson(res, 400, { error: "bad path" });
      return readOriginFile(req, res, abs);
    }

    // 静态校读页
    if (req.method === "GET") {
      let rel = decodeURIComponent(p);
      // 浏览器与 Node 共用同一份引擎：仅放行 /lib 下的 .js
      if (rel.startsWith("/lib/")) {
        const abs = safeJoin(path.join(ROOT, "lib"), rel.slice("/lib/".length));
        if (!abs || path.extname(abs) !== ".js") return send(res, 404, "not found", "text/plain; charset=utf-8");
        return fs.readFile(abs, (err, data) => {
          if (err) return send(res, 404, "not found", "text/plain; charset=utf-8");
          send(res, 200, data, MIME[".js"]);
        });
      }
      if (rel === "/") rel = "/index.html";
      const abs = safeJoin(PUBLIC_DIR, rel.slice(1));
      if (!abs) return send(res, 404, "not found", "text/plain; charset=utf-8");
      return fs.readFile(abs, (err, data) => {
        if (err) return send(res, 404, "not found", "text/plain; charset=utf-8");
        const ext = path.extname(abs).toLowerCase();
        send(res, 200, data, MIME[ext] || "application/octet-stream");
      });
    }

    send(res, 404, "not found", "text/plain; charset=utf-8");
  });

  server.dataRoot = dataRoot;
  return server;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let port = 0;
  let dataRoot = DEFAULT_DATA_ROOT;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--port") port = Number(args[++i]);
    else if (args[i] === "--data-root") dataRoot = path.resolve(args[++i]);
  }
  const svr = createServer(dataRoot);
  svr.listen(port, "127.0.0.1", () => {
    const actual = svr.address().port;
    console.log("校读页: http://127.0.0.1:" + actual + "/");
    console.log("数据根: " + svr.dataRoot);
    console.log("flush");
  });
}

module.exports = { createServer };
