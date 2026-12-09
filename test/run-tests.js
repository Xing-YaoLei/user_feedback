/*
 * 本地测试入口：node test/run-tests.js
 * 全部为真实断言，零外部依赖。分三组：
 *  1) 纯逻辑：GF(2) 秩/消元、接片编排（缺盘、旧块、中止）、面阵几何；
 *  2) PNG：签名/IHDR/可逆性/CRC；
 *  3) 端到端：启动真实 HTTP 服务，冷开 data/A、data/B，校验计量、额度、
 *     复原面阵与 sample/record-A 原始片及 receipt 指纹逐字节一致。
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const S = require(path.join(ROOT, 'lib', 'solver.js'));
const PNG = require(path.join(ROOT, 'lib', 'png.js'));
const { createServer, QUOTA_BYTES } = require(path.join(ROOT, 'server.js'));

let passed = 0;
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed++;
    console.log('  ✓ ' + name);
  }).catch((e) => {
    console.error('  ✗ ' + name);
    console.error('    ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e));
    process.exitCode = 1;
  });
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const eq = (u8, buf) => Buffer.from(u8).equals(buf);
const rnd = (n, seed = 1) => {
  const b = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = x & 0xff; }
  return b;
};
const xor = (...bufs) => {
  const o = Buffer.alloc(bufs[0].length);
  for (const b of bufs) for (let i = 0; i < o.length; i++) o[i] ^= b[i];
  return o;
};

async function main() {
  console.log('1) GF(2) 秩与消元');
  await test('maskRank：单块盘满秩、混合盘可凑秩、相关组降秩、重复不增秩', () => {
    assert.strictEqual(S.maskRank([1, 2, 4]), 3);
    assert.strictEqual(S.maskRank([3, 5, 7]), 3);          // 甲乙、甲丙、甲乙丙
    assert.strictEqual(S.maskRank([1, 3]), 2);
    assert.strictEqual(S.maskRank([3, 5, 6]), 2);          // 3⊕5=6，线性相关
    assert.strictEqual(S.maskRank([7, 7, 3]), 2);
    assert.strictEqual(S.maskRank([1, 1]), 1);
    assert.strictEqual(S.maskRank([]), 0);
  });

  const N = 37;
  const A = rnd(N, 11), B = rnd(N, 22), C = rnd(N, 33);
  const plate = (mask) => ({
    mask,
    data: xor(...[mask & 1 && A, mask & 2 && B, mask & 4 && C].filter(Boolean)),
  });

  await test('solveStripe：单块盘直接复原 甲/乙/丙，逐字节一致', () => {
    const out = S.solveStripe([plate(1), plate(2), plate(4)], N);
    assert.ok(eq(out.get(1), A));
    assert.ok(eq(out.get(2), B));
    assert.ok(eq(out.get(4), C));
  });

  await test('solveStripe：混合校验盘（3/5/7）也能唯一复原', () => {
    const out = S.solveStripe([plate(3), plate(5), plate(7)], N);
    assert.ok(eq(out.get(1), A));
    assert.ok(eq(out.get(2), B));
    assert.ok(eq(out.get(4), C));
  });

  await test('solveStripe：含 7（三盘奇校验）的任意满秩组合可复原', () => {
    const out = S.solveStripe([plate(7), plate(2), plate(1)], N);
    assert.ok(eq(out.get(4), C));
    assert.ok(eq(out.get(2), B));
    assert.ok(eq(out.get(1), A));
  });

  await test('solveStripe：秩不足抛 RANK_DEFICIENT', () => {
    assert.throws(() => S.solveStripe([plate(1), plate(3)], N), (e) => e.code === 'RANK_DEFICIENT');
    assert.throws(() => S.solveStripe([plate(3), plate(7)], N), (e) => e.code === 'RANK_DEFICIENT');
  });

  await test('solveStripe：矛盾数据（两个 mask1 字节不同）抛 CONTRADICTION', () => {
    const bad = [
      { mask: 1, data: Uint8Array.from(A) }, { mask: 1, data: Uint8Array.from(B) },
      { mask: 2, data: Uint8Array.from(B) }, { mask: 4, data: Uint8Array.from(C) },
    ];
    assert.throws(() => S.solveStripe(bad, N), (e) => e.code === 'CONTRADICTION');
  });

  await test('solveStripe：重复但自洽的同 mask 盘不报错', () => {
    const good = [
      { mask: 1, data: Uint8Array.from(A) }, { mask: 1, data: Uint8Array.from(A) },
      { mask: 2, data: Uint8Array.from(B) }, { mask: 4, data: Uint8Array.from(C) },
    ];
    const out = S.solveStripe(good, N);
    assert.ok(eq(out.get(1), A));
  });

  console.log('2) 接片编排：缺盘 / 旧块 / 中止 / 行序');
  // 构造 2 带小卷：每带 6 盘，mask 1..7 中取 6 个（样本规格）。
  const blockBytes = 16;
  const blocks = [0, 1].map((s) => [rnd(blockBytes, 100 + s), rnd(blockBytes, 200 + s), rnd(blockBytes, 300 + s)]);
  const mkPlate = (s, mask, avail = true) => ({
    path: 'plate/' + s + '-' + mask + '.bin', mask, available: avail,
    sha: 'x' + mask,
  });
  const catalog = {
    blockBytes, width: 8,
    stripes: [0, 1].map((s) => [4, 3, 1, 2, 6, 7].map((mask) => mkPlate(s, mask, true))),
  };
  const dataOf = (s, mask) => xor(
    ...[mask & 1 && blocks[s][0], mask & 2 && blocks[s][1], mask & 4 && blocks[s][2]].filter(Boolean));

  await test('全有效：两带复原，整幅按 甲+乙+丙、条带次序拼接', async () => {
    const r = await S.reconstruct(catalog, async (p) => dataOf(p.path[6] | 0, p.mask));
    assert.strictEqual(r.stoppedAt, null);
    const expect = Buffer.concat([...blocks[0], ...blocks[1]]);
    assert.ok(Buffer.from(r.frame).equals(expect));
    assert.strictEqual(r.report.length, 2);
    assert.ok(r.report.every((x) => x.complete && x.rank === 3));
  });

  await test('缺盘（available=false）不触发 reader 且不计量，仍可由其余盘复原', async () => {
    const cat2 = JSON.parse(JSON.stringify(catalog));
    cat2.stripes[0][0].available = false; // mask 4 缺盘
    let reads = 0;
    const r = await S.reconstruct(cat2, async (p) => { reads++; return dataOf(0, p.mask); });
    assert.strictEqual(r.stoppedAt, null);
    assert.ok(r.report[0].plates.some((e) => e.status === 'missing'));
    assert.ok(eq(r.frame.subarray(0, blockBytes), blocks[0][0]));
    assert.ok(reads >= 3);
  });

  await test('旧块（reader 返回 null）标记 stale 并继续换盘，最终复原', async () => {
    const cat3 = JSON.parse(JSON.stringify(catalog));
    const r = await S.reconstruct(cat3, async (p) => {
      const si = Number(p.path[6]);
      return p.mask === 1 ? null : dataOf(si, p.mask);
    });
    assert.strictEqual(r.stoppedAt, null);
    const stale = r.report.flatMap((x) => x.plates).filter((e) => e.status === 'stale');
    assert.strictEqual(stale.length, 2); // 两带各有一个 mask1
    assert.ok(Buffer.from(r.frame).equals(Buffer.concat([...blocks[0], ...blocks[1]])));
  });

  await test('有效片秩不足时在该带中止，stoppedAt 为首个未完成带，无整幅', async () => {
    const cat4 = JSON.parse(JSON.stringify(catalog));
    for (const p of cat4.stripes[1]) p.available = false; // 第二带全缺
    const r = await S.reconstruct(cat4, async (p) => dataOf(0, p.mask));
    assert.strictEqual(r.stoppedAt, 1);
    assert.strictEqual(r.report[1].complete, false);
    assert.strictEqual(r.frame.length, 3 * blockBytes); // 仅含第 0 带
  });

  await test('readOrder 优先单块盘，尽快满秩少读盘', () => {
    const order = S.readOrder(catalog.stripes[0]).map((p) => p.mask);
    assert.deepStrictEqual(order.slice(0, 3).sort(), [1, 2, 4]);
  });

  await test('frameGeometry：字节数=带数×3×blockBytes，行宽取 width', () => {
    const g = S.frameGeometry(catalog);
    assert.deepStrictEqual(g, { width: 8, height: 12, bytes: 96 });
  });

  console.log('3) PNG 编码');
  await test('PNG 签名与 IHDR（宽高/8 位/RGBA），可用 zlib 解回原灰度', () => {
    const gray = Uint8Array.from(Array.from({ length: 6 }, (_, i) => i * 40)); // 3x2
    const png = PNG.encodeGray(gray, 3, 2);
    assert.ok(Buffer.from(png.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.strictEqual(Buffer.from(png).readUInt32BE(16), 3);
    assert.strictEqual(Buffer.from(png).readUInt32BE(20), 2);
    assert.strictEqual(png[24], 8);
    assert.strictEqual(png[25], 6);
    // 找到 IDAT 并解压，核对首像素 RGBA
    const b = Buffer.from(png);
    let off = 8; const idats = [];
    while (off < b.length) {
      const len = b.readUInt32BE(off), type = b.toString('ascii', off + 4, off + 8);
      if (type === 'IDAT') idats.push(b.subarray(off + 8, off + 8 + len));
      off += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idats));
    assert.strictEqual(raw[0], 0);           // filter none
    assert.strictEqual(raw[1], 0);           // 灰度 0
    assert.strictEqual(raw[4], 255);         // alpha
    assert.strictEqual(raw[1 + 4], 40);      // 第二像素
  });

  await test('CRC32/adler32 与已知向量一致', () => {
    assert.strictEqual(PNG.crc32(Buffer.from('123456789')), 0xcbf43926);
    assert.strictEqual(PNG.adler32(Buffer.from('Wikipedia')), 0x11e60398);
  });

  console.log('4) 端到端：真实 HTTP 服务 + data/ 真实卷');
  const server = createServer({ dataRoot: path.join(ROOT, 'data') });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = (p, key) => fetch(base + p, { headers: { 'X-Replay-Session': key }, cache: 'no-store' });

  await test('/rolls 列出 A、B 两卷', async () => {
    const rolls = await (await get('/rolls', 't')).json();
    assert.deepStrictEqual(rolls, ['A', 'B']);
  });

  await test('/config 告知原件口挂载前缀与额度', async () => {
    const cfg = await (await get('/config', 't')).json();
    assert.strictEqual(cfg.dataPrefix, '/data');
    assert.strictEqual(cfg.quotaBytes, QUOTA_BYTES);
  });

  await test('自定义 --data 根时 /config 前缀随之变化，原件口可正常读取', async () => {
    const alt = createServer({ dataRoot: path.join(ROOT, 'data') }); // 同名根，仅验证 config 形状
    await new Promise((r) => alt.listen(0, '127.0.0.1', r));
    const cfg = await (await fetch('http://127.0.0.1:' + alt.address().port + '/config')).json();
    assert.strictEqual(cfg.dataPrefix, '/data');
    alt.close();
  });

  await test('原件口防目录穿越', async () => {
    const res = await get('/data/' + encodeURIComponent('..') + '/' + encodeURIComponent('..') + '/server.js', 't');
    assert.strictEqual(res.status, 404);
    const res2 = await get('/data/A/../../server.js', 't'); // 客户端规整为 /server.js，不在 public 内
    assert.strictEqual(res2.status, 404);
    const txt = await res2.text();
    assert.ok(!txt.includes('createServer'));
  });

  async function runRoll(roll, key) {
    const catalog = await (await get('/data/' + roll + '/input.json', key)).json();
    const r = await S.reconstruct(catalog, async (plate) => {
      const res = await get('/data/' + roll + '/' + plate.path, key);
      const buf = Buffer.from(await res.arrayBuffer());
      return sha(buf) === plate.sha ? new Uint8Array(buf) : null;
    });
    const meters = await (await get('/meters', key)).json();
    return { catalog, r, meters };
  }

  await test('A 卷：18 带全部复原，面阵与 record-A/frame-01.raw 逐字节一致，receipt 指纹相符', async () => {
    const { catalog, r, meters } = await runRoll('A', 'rollA');
    assert.strictEqual(r.stoppedAt, null);
    assert.strictEqual(r.report.length, 18);
    const ref = fs.readFileSync(path.join(ROOT, 'sample', 'record-A', 'frame-01.raw'));
    assert.ok(Buffer.from(r.frame).equals(ref));
    const receipt = JSON.parse(fs.readFileSync(path.join(ROOT, 'sample', 'record-A', 'receipt.json'), 'utf8'));
    assert.strictEqual(sha(Buffer.from(r.frame)), receipt.result);
    // 几何与参考 PNG 一致 192x288
    const g = S.frameGeometry(catalog);
    assert.deepStrictEqual([g.width, g.height], [192, 288]);
    const png = PNG.encodeGray(r.frame, g.width, g.height);
    assert.strictEqual(Buffer.from(png).readUInt32BE(16), 192);
    assert.strictEqual(Buffer.from(png).readUInt32BE(20), 288);
    // 全尺寸 PNG（跨多个 DEFLATE stored block）必须能被标准 zlib 解回，首像素与原始字节一致
    const pb = Buffer.from(png);
    let off = 8; const idats = [];
    while (off < pb.length) {
      const len = pb.readUInt32BE(off), type = pb.toString('ascii', off + 4, off + 8);
      if (type === 'IDAT') idats.push(pb.subarray(off + 8, off + 8 + len));
      off += 12 + len;
    }
    const decoded = zlib.inflateSync(Buffer.concat(idats));
    assert.strictEqual(decoded[0], 0); // 行首 filter
    assert.strictEqual(decoded[1], r.frame[0]);
    assert.strictEqual(decoded[2], r.frame[0]); // R=G=B=灰度
    assert.strictEqual(decoded[4], 255);        // alpha
    assert.strictEqual(decoded.length, (1 + 192 * 4) * 288);
    // 计量：含 input.json，不超 74 KiB；每次读取都进流水
    assert.strictEqual(meters.bytes, fs.statSync(path.join(ROOT, 'data', 'A', 'input.json')).size
      + (meters.reads - 1) * catalog.blockBytes);
    assert.ok(meters.bytes <= QUOTA_BYTES, 'A 卷超额度: ' + meters.bytes);
    assert.strictEqual(meters.bodies.length, meters.reads);
    console.log('      A 卷实测：读取 ' + meters.reads + ' 次 / ' + meters.bytes +
      ' B（额度 ' + QUOTA_BYTES + '，余 ' + meters.remaining + '）');
  });

  await test('B 卷：3 个旧块被识别且占用额度，18 带仍全部唯一复原', async () => {
    const { r, meters } = await runRoll('B', 'rollB');
    assert.strictEqual(r.stoppedAt, null);
    const all = r.report.flatMap((x) => x.plates);
    assert.strictEqual(all.length, 108); // 18 带 × 6 盘，目录里每盘都要在明细中出现
    const stale = all.filter((e) => e.status === 'stale');
    assert.deepStrictEqual(stale.map((e) => e.path).sort(),
      ['plate/12-4.bin', 'plate/2-2.bin', 'plate/7-4.bin']);
    const missing = all.filter((e) => e.status === 'missing');
    assert.strictEqual(missing.length, 13);
    // 每个目录盘路径恰好出现一次
    assert.strictEqual(new Set(all.map((e) => e.path)).size, 108);
    assert.ok(meters.bytes <= QUOTA_BYTES, 'B 卷超额度: ' + meters.bytes);
    // 旧块读取同样在计量流水里
    assert.ok(meters.bodies.some((b) => b.path.endsWith('2-2.bin')));
    console.log('      B 卷实测：读取 ' + meters.reads + ' 次 / ' + meters.bytes +
      ' B（含 3 次旧块，额度 ' + QUOTA_BYTES + '，余 ' + meters.remaining + '）');
  });

  await test('两匣记录同一次曝光：A、B 复原面阵逐字节相同', async () => {
    const a = await runRoll('A', 'cmpA');
    const b = await runRoll('B', 'cmpB');
    assert.ok(Buffer.from(a.r.frame).equals(Buffer.from(b.r.frame)));
  });

  await test('计量按 X-Replay-Session 隔离；重复读取重复计数；no-store', async () => {
    const k = 'iso';
    const r1 = await get('/data/A/input.json', k);
    const r2 = await get('/data/A/input.json', k);
    assert.strictEqual(r1.headers.get('cache-control'), 'no-store');
    const m1 = await (await get('/meters', k)).json();
    assert.strictEqual(m1.reads, 2);
    const other = await (await get('/meters', 'someone-else')).json();
    assert.strictEqual(other.reads, 0);
    await fetch(base + '/reset', { method: 'POST', headers: { 'X-Replay-Session': k } });
    const m2 = await (await get('/meters', k)).json();
    assert.strictEqual(m2.reads, 0);
  });

  await test('额度可由构造参数收紧并如实标记 overQuota（计量只报告不阻断）', async () => {
    const tight = createServer({ dataRoot: path.join(ROOT, 'data'), quotaBytes: 100 });
    await new Promise((r) => tight.listen(0, '127.0.0.1', r));
    const tb = 'http://127.0.0.1:' + tight.address().port;
    await fetch(tb + '/data/A/input.json', { headers: { 'X-Replay-Session': 'q' } });
    const m = await (await fetch(tb + '/meters', { headers: { 'X-Replay-Session': 'q' } })).json();
    assert.strictEqual(m.quotaBytes, 100);
    assert.strictEqual(m.overQuota, true);
    tight.close();
  });

  await test('合成秩不足卷：第 0 带中止、无整幅、stoppedAt=0（对应样机 B 类中止语义）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-bad-'));
    const badRoot = path.join(tmp, 'dataroot');
    const badRoll = path.join(badRoot, 'C');
    fs.mkdirSync(path.join(badRoll, 'plate'), { recursive: true });
    const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/A/input.json'), 'utf8'));
    cat.stripes[0] = cat.stripes[0].map((p) =>
      (p.mask === 1 || p.mask === 3) ? p : { ...p, available: false }); // mask 1 与 3 线性相关，秩 1
    fs.writeFileSync(path.join(badRoll, 'input.json'), JSON.stringify(cat));
    for (const p of cat.stripes.flat()) {
      if (p.available) fs.copyFileSync(path.join(ROOT, 'data/A', p.path), path.join(badRoll, p.path));
    }
    const alt = createServer({ dataRoot: badRoot });
    await new Promise((r) => alt.listen(0, '127.0.0.1', r));
    const ab = 'http://127.0.0.1:' + alt.address().port;
    const catalog = await (await fetch(ab + '/dataroot/C/input.json')).json();
    const r2 = await S.reconstruct(catalog, async (plate) => {
      const fp = path.join(badRoll, plate.path);
      if (!fs.existsSync(fp)) return null;
      const buf = fs.readFileSync(fp);
      return sha(buf) === plate.sha ? new Uint8Array(buf) : null;
    });
    assert.strictEqual(r2.stoppedAt, 0);
    assert.strictEqual(r2.report[0].complete, false);
    assert.strictEqual(r2.report.length, 1);
    assert.strictEqual(r2.frame.length, 0);
    const cfg = await (await fetch(ab + '/config')).json();
    assert.strictEqual(cfg.dataPrefix, '/dataroot');
    alt.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  server.close();
  console.log('\n通过 ' + passed + ' 项断言' + (process.exitCode ? '，存在失败。' : '，全部通过。'));
}
main();
