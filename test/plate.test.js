// Real assertions for the plate-making transform against the provided data.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadSource, buildPlan, renderTable, expectedReaderResult } from '../src/plate.js';
import { parseHtml, findTables, readTable, readCell } from '../src/table.js';
import { buildEdition, writeDist, ROOT } from '../src/build.js';
import { forbiddenTokens, EDITION_LIMIT_BYTES } from '../src/verify.js';

const SAMPLE = path.join(ROOT, 'sample');
const readText = (p) => fs.readFileSync(p, 'utf8');
const readJson = (p) => JSON.parse(readText(p));

const editions = {};
before(async () => {
  editions.A = await buildEdition('A');
  editions.B = await buildEdition('B');
});

function readerOf(html) {
  return readTable(findTables(parseHtml(html))[0]);
}

function receiptCell(receipt, cabinet, head, scale) {
  const scales = receipt.result[0];
  const si = scales.indexOf(scale);
  const row = receipt.result[1].find((r) => r[0] === cabinet && r[1] === head);
  assert.ok(row, `回执中找不到行 ${cabinet}/${head}`);
  return { owner: row[2][si][0], text: row[2][si][1] };
}

test('源格册：两卷都是六柜 × 24 刻度 × 12 排的真实数据', () => {
  for (const roll of ['A', 'B']) {
    const src = editions[roll].source;
    assert.equal(src.scales.length, 24);
    assert.deepEqual(src.scales.filter((s) => s.ed === 'desk').map((s) => s.name),
      ['刻度02', '刻度09', '刻度16', '刻度23']);
    assert.equal(src.cabinets.length, 6);
    src.cabinets.map((c, i) => assert.equal(c.name, `柜${i}`));
    for (const cab of src.cabinets) assert.equal(cab.rows.length, 12);
  }
  const srcA = editions.A.source;
  const srcB = editions.B.source;
  for (let g = 0; g < 6; g += 1) {
    assert.equal(srcA.cabinets[g].rows[0].ed, 'open', `A 柜${g} 首排应为公开排`);
    assert.equal(srcB.cabinets[g].rows[0].ed, 'desk', `B 柜${g} 首排应为内校排`);
    for (const y of [4, 8]) {
      assert.equal(srcA.cabinets[g].rows[y].ed, 'desk');
      assert.equal(srcB.cabinets[g].rows[y].ed, 'desk');
    }
  }
});

test('A 卷：我方发行表与随卷录制的样机成品 record-A/sample.html 逐字节一致', () => {
  const golden = readText(path.join(SAMPLE, 'record-A', 'sample.html'));
  const srcA = loadSource(readText(path.join(SAMPLE, 'A', 'casting.html')));
  const table = renderTable(buildPlan(srcA));
  assert.equal(table.length, golden.length);
  assert.equal(table, golden, '发行表序列化结果应与录制金样完全相同（含重算后的 colspan/rowspan 与属性次序）');
});

test('A 卷：禁脚本读表结果与 record-A/receipt.json 的 60 排 × 20 刻度逐格一致', () => {
  const receipt = readJson(path.join(SAMPLE, 'record-A', 'receipt.json'));
  const reader = readerOf(editions.A.html);
  assert.deepEqual(reader.scales, receipt.result[0]);
  const gotRows = reader.cabinets.flatMap((c) => c.rows.map((r) => [
    c.label, r.head, r.cells.map((x) => [x.owner, x.text]),
  ]));
  assert.equal(gotRows.length, 60);
  assert.deepEqual(gotRows, receipt.result[1]);
});

test('两卷：通用表格读表器展开结果与制版计划矩阵完全一致', () => {
  for (const roll of ['A', 'B']) {
    const ed = editions[roll];
    const reader = readerOf(ed.html);
    assert.deepEqual(reader, expectedReaderResult(ed.plan), `${roll} 读表矩阵与计划不符`);
    assert.equal(reader.scales.length, 20);
    assert.equal(reader.cabinets.length, 6);
  }
  assert.equal(readerOf(editions.A.html).cabinets.reduce((n, c) => n + c.rows.length, 0), 60);
  assert.equal(readerOf(editions.B.html).cabinets.reduce((n, c) => n + c.rows.length, 0), 54);
});

test('体积：六柜整册 UTF-8 文件均不超过 10 KiB', () => {
  for (const roll of ['A', 'B']) {
    assert.ok(editions[roll].bytes <= EDITION_LIMIT_BYTES,
      `${roll} 卷 ${editions[roll].bytes} > ${EDITION_LIMIT_BYTES}`);
    assert.ok(editions[roll].report.ok, `${roll} 卷校验报告存在失败项`);
  }
});

test('防泄漏：内校字模号、正文与撤下表头不出现在发行文件中', () => {
  for (const roll of ['A', 'B']) {
    const html = editions[roll].html;
    for (const token of forbiddenTokens(editions[roll].source)) {
      assert.ok(!html.includes(token.value),
        `${roll} 卷成品泄漏 ${token.kind}「${token.value}」`);
    }
    // 显式抽查若干最敏感的内校令牌。
    const spot = roll === 'A'
      ? ['字模8447027', 'g0x20y0', '字模9475796', 'g1x14y0', '刻度02', '刻度23', '排0.4', '排5.8']
      : ['字模9485067', 'g5x0y0', '字模8447027', 'g0x20y0', '刻度09', '刻度16', '排0.0', '排3.8'];
    for (const s of spot) assert.ok(!html.includes(s), `${roll} 成品应删除敏感串 ${s}`);
  }
  // 公开内容必须在。
  assert.ok(editions.A.html.includes('排0.0') && editions.A.html.includes('字模2536836') && editions.A.html.includes('g0x0y0'));
  assert.ok(editions.B.html.includes('排0.1') && editions.B.html.includes('字模2536836') && editions.B.html.includes('g0x0y0'));
});

test('无脚本契约：成品是完整 UTF-8 HTML 文档，仅一张表且不含脚本/事件属性', () => {
  for (const roll of ['A', 'B']) {
    const html = editions[roll].html;
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<meta charset="utf-8">/i);
    assert.match(html, /<html lang="zh-CN">/i);
    assert.equal(findTables(parseHtml(html)).length, 1);
    assert.ok(!/<script[\s>]/i.test(html), `${roll} 不应含 script`);
    assert.ok(!/javascript:/i.test(html));
    assert.ok(!/\son[a-z]+\s*=/i.test(html), `${roll} 不应含事件属性`);
    const reader = readerOf(html);
    for (const cab of reader.cabinets) {
      assert.match(cab.label, /^柜[0-5]$/);
      for (const row of cab.rows) assert.match(row.head, /^排[0-5]\.\d{1,2}$/);
    }
  }
});

test('B 卷核心场景：撤掉每柜首排内校排后，跨排跨列长字模归属仍正确', () => {
  const readB = readerOf(editions.B.html);
  // g3x0y0 是公开长字模（rowspan=0 到柜末），却起印在被撤的内校首排 排3.0；
  // 它覆盖的 排3.1/刻度00 必须仍读到原字模号与文字（旧 B 录制在此误留空）。
  assert.deepEqual(readCell(readB, '柜3', '排3.1', '刻度00'),
    { owner: 'g3x0y0', text: '字模4812576' });
  // g0x2y0 横跨被撤刻度02 与被撤首排，缩减后落在 刻度03/04 × 排0.1/0.2。
  assert.deepEqual(readCell(readB, '柜0', '排0.1', '刻度03'),
    { owner: 'g0x2y0', text: '字模9640563' });
  assert.deepEqual(readCell(readB, '柜0', '排0.2', '刻度04'),
    { owner: 'g0x2y0', text: '字模9640563' });
  // 内校字模 g5x0y0 覆盖的公开位保持留空。
  assert.deepEqual(readCell(readB, '柜5', '排5.1', '刻度00'), { owner: '', text: '' });
  // 内校字模 g0x20y0（desk，跨被撤刻度23）覆盖 刻度20-22 × 排0.1/0.2，全部留空。
  for (const scale of ['刻度20', '刻度21', '刻度22']) {
    assert.deepEqual(readCell(readB, '柜0', '排0.1', scale), { owner: '', text: '' });
  }
  // 普通公开字模照常可读。
  assert.deepEqual(readCell(readB, '柜5', '排5.9', '刻度00'),
    { owner: 'g5x0y9', text: '字模9899112' });
  assert.deepEqual(readCell(readB, '柜2', '排2.3', '刻度10'),
    { owner: 'g2x10y3', text: '字模9850004' });

  // 对照随题录制的旧设备 B 回执：同一坐标当时被错误读空，证明本实现修复了该缺陷。
  const receiptB = readJson(path.join(SAMPLE, 'record-B', 'receipt.json'));
  assert.deepEqual(receiptCell(receiptB, '柜3', '排3.1', '刻度00'), { owner: '', text: '' });
  assert.deepEqual(receiptCell(receiptB, '柜0', '排0.1', '刻度03'), { owner: '', text: '' });
});

test('dist 产物：writeDist 落盘的两个文件与最新构建逐字节一致且合规', async () => {
  const written = await writeDist();
  assert.equal(written.length, 2);
  for (const item of written) {
    const roll = item.key;
    const onDisk = readText(item.file);
    assert.equal(onDisk, editions[roll].html, `dist/edition-${roll.toLowerCase()}.html 与内存构建不一致`);
    assert.ok(Buffer.byteLength(onDisk, 'utf8') <= EDITION_LIMIT_BYTES);
  }
  // Canonical root-level standalone book (A roll).
  const rootEdition = readText(path.join(ROOT, 'edition.html'));
  assert.equal(rootEdition, editions.A.html);
  assert.ok(Buffer.byteLength(rootEdition, 'utf8') <= EDITION_LIMIT_BYTES);
});
