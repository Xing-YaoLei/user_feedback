"use strict";
// 仅运行非浏览器测试（浏览器测试由 test/browser.js 独立承担）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const ROOT = path.join(__dirname, "..");
const SAMPLE = path.join(ROOT, "sample");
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
async function scanLocal(roll) {
  const input = readJson(path.join(SAMPLE, roll, "input.json"));
  return engine.scanRoll(input, async (p) => readJson(path.join(SAMPLE, roll, p)));
}
async function withServer(dataRoot, fn) {
  const svr = createServer(dataRoot);
  await new Promise((r) => svr.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + svr.address().port;
  try { return await fn(base); } finally { await new Promise((r) => svr.close(r)); }
}

test("折合规则", () => {
  assert.equal(engine.fold("qß"), "qss");
  assert.equal(engine.fold("QÉ"), "qe");
  assert.equal(engine.fold("qé"), "qe");
  assert.equal(engine.fold("qﬁ"), "qfi");
  assert.equal(engine.fold("ﬃ"), "ffi");
  assert.equal(engine.fold("👩‍🔧z"), "👩‍🔧z");
  assert.equal(engine.fold("À̧"), "a");
});

test("原字 UTF-16 偏移", () => {
  const gs = engine.graphemes("a👩‍🔧zé");
  assert.deepEqual(gs.map((g) => g.text), ["a", "👩‍🔧", "z", "é"]);
  assert.equal(gs[1].start, 1);
  assert.equal(gs[1].end, 1 + "👩‍🔧".length);
});

test("命中连字一部分扩展为完整原字", () => {
  assert.deepEqual(engine.searchLine(engine.analyzeLine(["qﬁ."]), "f"),
    [{ start: 1, end: 2, text: "ﬁ" }]);
});

test("重叠登记与同区间去重", () => {
  assert.deepEqual(engine.searchLine(engine.analyzeLine(["aaaa"]), "aa"),
    [{ start: 0, end: 2, text: "aa" }, { start: 1, end: 3, text: "aa" }, { start: 2, end: 4, text: "aa" }]);
  // 预组 é（U+00E9）折合为 e：每个原字各产生一次命中，区间不重复登记
  const hits = engine.searchLine(engine.analyzeLine(["éé"]), engine.fold("e"));
  assert.deepEqual(hits.map((h) => [h.start, h.end]), [[0, 1], [1, 2]]);
  assert.deepEqual(hits.map((h) => h.text), ["é", "é"]);
});

test("组合附标跨片仍按整行连读命中", () => {
  // 分片 ["x "(0-2),"q"(2-3),"é"(3-5)," qe"(5-8),"́."(8-10)]，连读为 x qé qé.
  // 第一个 qé 跨片1/2（预组 é）；第二个 q 与锐音符分别落在片3、片4，仍按整行连读命中。
  const hits = engine.searchLine(engine.analyzeLine(["x ", "q", "é", " qe", "́."]), engine.fold("qé"));
  assert.deepEqual(hits.map((h) => [h.start, h.end]), [[2, 4], [5, 8]]);
  // 两条选区折合后都等于 qe，且都含 q 与锐音符（组合或预组）
  assert.deepEqual(hits.map((h) => engine.fold(h.text)), ["qe", "qe"]);
  assert.deepEqual(hits.map((h) => [...h.text].map((c) => c.codePointAt(0))),
    [[0x71, 0xe9], [0x71, 0x65, 0x301]]);
});

test("A 卷与样机 record-A 完全一致", async () => {
  const got = await scanLocal("A");
  assert.deepEqual(got.results, readJson(path.join(SAMPLE, "record-A", "receipt.json")).result);
  assert.deepEqual(got.results.map((r) => r.length), [36, 56, 56, 56, 56]);
});

test("alphabet 剪枝只读 4 个特殊 shard", async () => {
  const got = await scanLocal("A");
  assert.deepEqual(got.eligibleShards, ["book/1.json", "book/6.json", "book/11.json", "book/16.json"]);
  assert.equal(got.skippedShards.length, 16);
  assert.ok(engine.shardCouldContain(" .adefhimnoqrstuz‍👩🔧", engine.fold("👩‍🔧z")));
  assert.ok(!engine.shardCouldContain(" .adeghilmnoprtu", engine.fold("qfi")));
});

test("A/B 两种排版同定位且恢复样机丢失的三串", async () => {
  const a = await scanLocal("A");
  const b = await scanLocal("B");
  assert.deepEqual(b.results, a.results);
  assert.deepEqual(readJson(path.join(SAMPLE, "record-B", "receipt.json")).result.map((r) => r.length), [0, 28, 0, 0, 56]);
  const lines = new Map();
  for (const sh of readJson(path.join(SAMPLE, "B", "input.json")).shards) {
    for (const [id, pieces] of readJson(path.join(SAMPLE, "B", sh.path))) lines.set(id, pieces.join(""));
  }
  for (const group of b.results) for (const [id, s, e, text] of group) assert.equal(lines.get(id).slice(s, e), text);
});

test("冷开五次检字响应体 ≤13KiB（实测 A、B）", async () => {
  for (const roll of ["A", "B"]) {
    await withServer(SAMPLE, async (base) => {
      const h = { "X-Replay-Session": "budget-" + roll };
      await httpJson("POST", base + "/api/reset", h);
      const parsed = JSON.parse((await httpJson("GET", base + "/api/input?roll=" + roll, h)).body);
      const out = await engine.scanRoll(parsed, async (p) =>
        JSON.parse((await httpJson("GET", base + "/api/shard?roll=" + roll + "&path=" + encodeURIComponent(p), h)).body));
      const meters = JSON.parse((await httpJson("GET", base + "/api/meters", h)).body);
      assert.equal(meters.reads, 5);
      assert.ok(meters.bytes <= 13 * 1024, roll + " 超预算 " + meters.bytes);
      assert.deepEqual(out.results.map((r) => r.length), [36, 56, 56, 56, 56]);
      console.log("  实测 " + roll + " 卷: " + meters.bytes + " B（" + (meters.bytes / 1024).toFixed(2) +
        " KiB），余量 " + (13312 - meters.bytes) + " B");
    });
  }
});

test("原件口防越界", async () => {
  await withServer(SAMPLE, async (base) => {
    assert.equal((await httpJson("GET", base + "/api/shard?roll=A&path=" + encodeURIComponent("../replay.py"), {})).status, 400);
    assert.equal((await httpJson("GET", base + "/api/input?roll=../etc", {})).status, 400);
    assert.equal((await httpJson("GET", base + "/api/input?roll=A", {})).status, 200);
  });
});
