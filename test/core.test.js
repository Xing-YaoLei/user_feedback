import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeMappings,
  scriptLines,
  makeCoverage,
  analyzeComponent,
  computeRoll,
  diffManifests,
  compareWithRecord,
  componentCanFire,
} from '../src/core.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WS = path.resolve(HERE, '..');
const samplePath = (...p) => path.join(WS, 'sample', ...p);

/** 把有符号整数编码为 SourceMap VLQ 单字段（测试用小整数）。 */
function vlq(n) {
  const v = (Math.abs(n) << 1) | (n < 0 ? 1 : 0);
  let out = '';
  let rest = v;
  do {
    let digit = rest & 0x1f;
    rest >>= 5;
    if (rest > 0) digit |= 0x20;
    out += 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'[digit];
  } while (rest > 0);
  return out;
}
const seg = (...fields) => fields.map(vlq).join('');

describe('VLQ / 映射解析', () => {
  test('解码生成列增量、源位置与跨行状态累积', () => {
    // 第 0 行：A = 仅生成列(g=0)；IAAE = g+4, src+0, line+0, col+2
    // 第 1 行：CAAE = g+1(→1), src+0, line+0, col+2（源列在状态上 2→4）
    const lines = decodeMappings(`A,${seg(4, 0, 0, 2)};${seg(1, 0, 0, 2)}`);
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[0][0], { genCol: 0, hasSource: false });
    assert.equal(lines[0][1].genCol, 4);
    assert.equal(lines[0][1].hasSource, true);
    assert.equal(lines[0][1].source, 0);
    assert.equal(lines[0][1].line, 0);
    assert.equal(lines[0][1].col, 2);
    assert.equal(lines[1][0].genCol, 1);
    assert.equal(lines[1][0].col, 4); // 跨行累积
  });

  test('五字段段携带 name 索引', () => {
    const lines = decodeMappings(seg(0, 0, 0, 0, 3));
    assert.equal(lines[0][0].name, 3);
  });

  test('真实 b7 映射中 GCAA 段切换到第二个 sources（plate-01.ts）', async () => {
    const map = JSON.parse(await readFile(samplePath('A/e0/b7.js.map'), 'utf8'));
    const lines = decodeMappings(map.mappings);
    // 第 1 个生成行（row 1）末尾的 GCAA：g+3, sourceIdx+1, line+0, col+0
    const row1 = lines[1];
    const last = row1[row1.length - 1];
    assert.equal(last.hasSource, true);
    assert.equal(last.source, 1);
    assert.equal(map.sources[last.source], 'plate-01.ts');
  });
});

describe('UTF-16 行/列与嵌套区段', () => {
  test('scriptLines 以 UTF-16 码元计偏移，emoji 占两个码元且换行占一个', () => {
    const text = 'a😀b\ncd'; // 长度 7：a 0 / 😀 1-2 / b 3 / \n 4 / c 5 / d 6
    const ls = scriptLines(text);
    assert.deepEqual(ls, [
      { start: 0, length: 4 }, // 行内容 a😀b 的 UTF-16 长度 = 4（不含 \n）
      { start: 5, length: 2 },
    ]);
    assert.equal(text.length, 7);
  });

  test('最内层区段次数覆盖外层；区段外为 0', () => {
    const hit = makeCoverage([[0, 7, 1], [1, 3, 0]]);
    assert.equal(hit(0), 1);  // 仅外层
    assert.equal(hit(1), 0);  // 内层 [1,3) 覆盖代理对首码元
    assert.equal(hit(2), 0);
    assert.equal(hit(3), 1);  // 内层终点左闭右开
    assert.equal(hit(6), 1);
    assert.equal(hit(7), 0);  // 文件外
  });

  test('emoji 行的映射段按 UTF-16 列与 ranges 偏移精确对齐', () => {
    const script = 'a😀b\ncd';
    const map = {
      version: 3,
      sources: ['orig.ts'],
      mappings: [
        // 行0：段@g0 → orig@0.0，管 [0,3)；段@g3（UTF-16 列 3 = 'b'）→ orig@0.5，管 [3,4)
        `AAAA,${seg(3, 0, 0, 5)}`,
        // 行1：@g0 → 源行2 列1（源列状态 5 + (-4) = 1），管 [0,2) → 绝对 [5,7)
        seg(0, 0, 2, -4),
      ].join(';'),
    };
    // 只有偏移 3（'b'）被命中
    const res = analyzeComponent(
      { script: 'x.js', map: 'x.js.map', ranges: [[0, 7, 0], [3, 4, 1]] },
      script, map,
    );
    assert.deepEqual([...res.keys], ['orig.ts@0.5']);
    assert.equal(res.hits[0].firedAt, 3);
    assert.deepEqual(res.hits[0].absSpan, [3, 4]);
  });

  test('段内任一码元命中即录入该段起点位置；整段零覆盖则不录入', () => {
    const script = 'a😀b\ncd';
    const map = {
      version: 3, sources: ['orig.ts'],
      mappings: `AAAA,${seg(3, 0, 0, 5)};${seg(0, 0, 2, -4)}`,
    };
    // 外层全 0；内层 [1,3) 命中 emoji 代理对 —— 第一段 [0,3) 因含偏移 1/2 而命中 @0.0
    const res = analyzeComponent(
      { script: 'x.js', map: 'x.js.map', ranges: [[0, 7, 0], [1, 3, 1]] },
      script, map,
    );
    assert.deepEqual([...res.keys].sort(), ['orig.ts@0.0']);
  });

  test('只有生成列的段（未映射间隙）不产生位置，且不影响相邻带源段边界', () => {
    // 行0：@g0 带源 → @o@0.0 管 [0,? )；@g2 仅生成列；@g4 带源 → @o@0.9 管到行末长度 6
    const script = 'abcdef'; // 单行，UTF-16 长度 6
    const map = {
      version: 3, sources: ['o.ts'],
      mappings: `${seg(0, 0, 0, 0)},${vlq(2)},${seg(2, 0, 0, 9)}`,
    };
    // 全段命中
    const res = analyzeComponent(
      { script: 'x.js', map: 'x.js.map', ranges: [[0, 6, 1]] },
      script, map,
    );
    assert.deepEqual([...res.keys].sort(), ['o.ts@0.0', 'o.ts@0.9']);
    const first = res.hits.find((h) => h.key === 'o.ts@0.0');
    // 下一段起点 g=2（即使它只有生成列）决定边界
    assert.deepEqual(first.span, [0, 2]);
    const second = res.hits.find((h) => h.key === 'o.ts@0.9');
    assert.deepEqual(second.span, [4, 6]); // 行末，不含换行（本脚本无换行）
  });

  test('componentCanFire 仅凭录制 ranges 判定读取必要性', () => {
    assert.equal(componentCanFire([[0, 1008, 0]]), false);
    assert.equal(componentCanFire([[0, 1026, 0], [64, 879, 0], [293, 416, 1]]), true);
  });
});

describe('随题真实数据端到端（sample/A、sample/B）', () => {
  async function loadRoll(roll) {
    const manifest = JSON.parse(await readFile(samplePath(roll, 'input.json'), 'utf8'));
    const readText = (rel) => readFile(samplePath(roll, rel), 'utf8');
    return { manifest, result: await computeRoll(manifest, readText, {
      manifestBytes: Buffer.byteLength(await readFile(samplePath(roll, 'input.json')), 'utf8'),
    }) };
  }

  test('A 卷核算结果与 record-A 两份样机清单逐成员且逐顺序一致（各 216）', async () => {
    const { result } = await loadRoll('A');
    const recAdded = JSON.parse(await readFile(samplePath('record-A/added.json'), 'utf8'));
    const recRetired = JSON.parse(await readFile(samplePath('record-A/retired.json'), 'utf8'));
    assert.equal(result.added.length, 216);
    assert.equal(result.retired.length, 216);
    assert.deepEqual(result.added, recAdded);   // 我们的字典序与样机记录同序
    assert.deepEqual(result.retired, recRetired);
    assert.deepEqual(new Set(result.added), new Set(recAdded));
    assert.equal(compareWithRecord(result.added, recAdded).match, true);
    assert.equal(compareWithRecord(result.retired, recRetired).match, true);
  });

  test('A 卷冷开读取足迹恰为 19722 字节且 ≤ 21 KiB，共 17 个响应体', async () => {
    const { result } = await loadRoll('A');
    assert.equal(result.totalBytes, 19722);
    assert.ok(result.totalBytes <= 21 * 1024, '21 KiB 预算');
    assert.equal(result.readLog.length, 16); // 8 个活动分件 × script+map；input.json 另计
    assert.equal(result.componentCount, 28); // 两轮 × 14 分件全部登记
    const readScripts = result.buildResults.flatMap((b) => b.components.filter((c) => c.read).map((c) => c.script));
    assert.deepEqual(new Set(readScripts), new Set([
      'e0/b1.js', 'e0/b4.js', 'e0/b7.js', 'e0/b11.js',
      'e1/b1.js', 'e1/b4.js', 'e1/b7.js', 'e1/b11.js',
    ]));
    assert.equal(readScripts.length, 8);
    const skipped = result.buildResults.flatMap((b) => b.components.filter((c) => c.skipped)).length;
    assert.equal(skipped, 20);
  });

  test('B 卷唯一录制差异 e1/b4 中段次数归零后：新增 181、退出 228，全部差异落在 plate-04.ts', async () => {
    const { result } = await loadRoll('B');
    const recAdded = JSON.parse(await readFile(samplePath('record-B/added.json'), 'utf8'));
    const recRetired = JSON.parse(await readFile(samplePath('record-B/retired.json'), 'utf8'));
    assert.equal(result.added.length, 181);
    assert.equal(result.retired.length, 228);

    const cmpAdd = compareWithRecord(result.added, recAdded);
    const cmpRet = compareWithRecord(result.retired, recRetired);
    assert.equal(cmpAdd.match, false);
    assert.equal(cmpAdd.missing.length, 35); // 样机仍报 A 的新增 216
    assert.equal(cmpAdd.extra.length, 0);
    assert.equal(cmpRet.match, false);
    assert.equal(cmpRet.missing.length, 0);
    assert.equal(cmpRet.extra.length, 12); // 12 个 plate-04 位置由共享转为退出

    const allDiff = [...cmpAdd.missing, ...cmpRet.extra];
    assert.ok(allDiff.length > 0);
    assert.ok(allDiff.every((k) => k.startsWith('plate-04.ts@')), allDiff.filter((k) => !k.startsWith('plate-04.ts@')).join(','));
    assert.deepEqual(cmpRet.extra.sort(), [
      'plate-04.ts@1.4', 'plate-04.ts@10.4', 'plate-04.ts@11.4', 'plate-04.ts@12.5',
      'plate-04.ts@13.4', 'plate-04.ts@14.4', 'plate-04.ts@15.5', 'plate-04.ts@2.4',
      'plate-04.ts@3.5', 'plate-04.ts@4.4', 'plate-04.ts@8.4', 'plate-04.ts@9.5',
    ].sort());

    // B 的 e1/b4 仅内层 [293,416,1] 命中：72 个带源段中只 25 段开火
    const b4new = result.buildResults[1].components.find((c) => c.script === 'e1/b4.js');
    assert.equal(b4new.mappedSegments, 72);
    assert.equal(b4new.firedSegments, 25);
  });

  test('diffManifests 精确找出 A/B 之间唯一的 ranges 差异', async () => {
    const mA = JSON.parse(await readFile(samplePath('A/input.json'), 'utf8'));
    const mB = JSON.parse(await readFile(samplePath('B/input.json'), 'utf8'));
    const diffs = diffManifests(mA, mB);
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].kind, 'rangeChanged');
    assert.equal(diffs[0].buildIndex, 1);
    assert.equal(diffs[0].script, 'e1/b4.js');
    assert.equal(diffs[0].rangeIndex, 1);
    assert.deepEqual(diffs[0].before, [64, 879, 1]);
    assert.deepEqual(diffs[0].after, [64, 879, 0]);
    // 反向比对同样只有一处
    assert.equal(diffManifests(mB, mA).length, 1);
  });

  test('A、B 真实核算清单互不相同，而随题样机导出逐字节相同（缺陷复现）', async () => {
    const a = await loadRoll('A');
    const b = await loadRoll('B');
    assert.notDeepEqual(a.result.added, b.result.added);
    assert.notDeepEqual(a.result.retired, b.result.retired);
    const [ra, rb] = await Promise.all([
      readFile(samplePath('record-A/added.json'), 'utf8'),
      readFile(samplePath('record-B/added.json'), 'utf8'),
    ]);
    assert.equal(ra, rb); // 样机对两份不同录制给出同一份新增
    const [ta, tb] = await Promise.all([
      readFile(samplePath('record-A/retired.json'), 'utf8'),
      readFile(samplePath('record-B/retired.json'), 'utf8'),
    ]);
    assert.equal(ta, tb); // 退出同样被报成同一份
  });
});

describe('同格式新试印夹具 fixtures/demo（自造，含嵌套/间隙/非 BMP 行）', () => {
  test('核算结果与夹具 expected.json 一致（新增 2、退出 4，含跨轮共享去重）', async () => {
    const dir = path.join(WS, 'fixtures', 'demo');
    const manifest = JSON.parse(await readFile(path.join(dir, 'input.json'), 'utf8'));
    const expected = JSON.parse(await readFile(path.join(dir, 'expected.json'), 'utf8'));
    const result = await computeRoll(manifest, (rel) => readFile(path.join(dir, rel), 'utf8'));
    assert.deepEqual(result.added, expected.added);
    assert.deepEqual(result.retired, expected.retired);
    assert.equal(result.componentCount, 6); // 两轮 × 3 分件
    // 共享位置 @0.2、@1.9 同时出现在两轮，但不进入差集清单
    assert.ok(result.oldKeys.includes('demo-plate.ts@0.2'));
    assert.ok(result.newKeys.includes('demo-plate.ts@0.2'));
    assert.ok(!result.added.includes('demo-plate.ts@0.2'));
    assert.ok(!result.retired.includes('demo-plate.ts@0.2'));
  });
});
