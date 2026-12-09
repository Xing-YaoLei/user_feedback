"use strict";

// 证明校读页可载入“任意同格式字卷”，而不是只绑定样本 A/B：
// 使用 test/fixtures/mini 这一独立小卷，覆盖跨片 ZWJ emoji、连字部分命中扩展、重叠命中。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const ROOT = path.join(__dirname, "..");
const MINI = path.join(ROOT, "test", "fixtures", "mini");
const engine = require(path.join(ROOT, "lib", "engine.js"));
const { createServer } = require(path.join(ROOT, "server.js"));
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

function httpJson(method, url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: headers || {} }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const expected = [
  [["10.01", 2, 3, "ﬁ"]],
  [["10.00", 2, 4, "na"], ["10.00", 4, 6, "na"]],
  [["10.01", 6, 11, "👩‍🔧"]],
];

test("载入自定义同格式字卷（引擎级）", async () => {
  const input = readJson(path.join(MINI, "input.json"));
  const out = await engine.scanRoll(input, async (p) => readJson(path.join(MINI, p)));
  assert.deepEqual(out.results, expected);
  assert.deepEqual(out.eligibleShards, ["book/0.json", "book/1.json"]);
  // 每条选区都能从对应行原文按 UTF-16 区间切回
  const lines = new Map();
  for (const sh of input.shards) for (const [id, pieces] of readJson(path.join(MINI, sh.path))) lines.set(id, pieces.join(""));
  for (const group of out.results) for (const [id, s, e, text] of group) assert.equal(lines.get(id).slice(s, e), text);
});

test("载入自定义同格式字卷（HTTP 数据根级，含真实读取计量）", async () => {
  const svr = createServer(MINI);
  await new Promise((r) => svr.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + svr.address().port;
  try {
    const h = { "X-Replay-Session": "mini" };
    await httpJson("POST", base + "/api/reset", h);
    const input = JSON.parse((await httpJson("GET", base + "/api/input?roll=" + encodeURIComponent("."), h)).body);
    const out = await engine.scanRoll(input, async (p) =>
      JSON.parse((await httpJson("GET", base + "/api/shard?roll=" + encodeURIComponent(".") + "&path=" + encodeURIComponent(p), h)).body));
    assert.deepEqual(out.results, expected);
    const meters = JSON.parse((await httpJson("GET", base + "/api/meters", h)).body);
    assert.equal(meters.reads, 3); // input + 2 shards，无多余读取
    assert.ok(meters.bytes > 0 && meters.bytes <= 13 * 1024);
  } finally {
    if (typeof svr.closeAllConnections === "function") svr.closeAllConnections();
    await new Promise((r) => svr.close(r));
  }
});
