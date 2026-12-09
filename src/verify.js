// Independent checks for a generated edition document:
//  1. a script-disabled-style parse + span expansion matches the plan matrix;
//  2. every withdrawn header / desk mold id / desk mold text is absent;
//  3. the byte budget and static-table contract hold.

import { parseHtml, findTables, readTable } from './table.js';
import { expectedReaderResult } from './plate.js';

export const EDITION_LIMIT_BYTES = 10 * 1024; // 10 KiB

function deepEqualMatrix(a, b) {
  if (a.scales.length !== b.scales.length) return `刻度数 ${a.scales.length} !== ${b.scales.length}`;
  for (let i = 0; i < a.scales.length; i += 1) {
    if (a.scales[i] !== b.scales[i]) return `刻度表头不一致: ${a.scales[i]} !== ${b.scales[i]}`;
  }
  if (a.cabinets.length !== b.cabinets.length) return `柜数 ${a.cabinets.length} !== ${b.cabinets.length}`;
  for (let ci = 0; ci < a.cabinets.length; ci += 1) {
    const ca = a.cabinets[ci];
    const cb = b.cabinets[ci];
    if (ca.label !== cb.label) return `柜名不一致: ${ca.label} !== ${cb.label}`;
    if (ca.rows.length !== cb.rows.length) {
      return `${ca.label} 排数 ${ca.rows.length} !== ${cb.rows.length}`;
    }
    for (let ri = 0; ri < ca.rows.length; ri += 1) {
      const ra = ca.rows[ri];
      const rb = cb.rows[ri];
      if (ra.head !== rb.head) return `${ca.label} 排头不一致: ${ra.head} !== ${rb.head}`;
      for (let j = 0; j < ra.cells.length; j += 1) {
        const x = ra.cells[j];
        const y = rb.cells[j];
        if (x.owner !== y.owner || x.text !== y.text) {
          return `${ca.label}/${ra.head}/${a.scales[j]} 读到 [${x.owner},“${x.text}”]，应为 [${y.owner},“${y.text}”]`;
        }
      }
    }
  }
  return null;
}

export function forbiddenTokens(source) {
  const tokens = [];
  for (const s of source.scales) {
    if (s.ed !== 'open') tokens.push({ kind: '撤下刻度表头', value: s.name });
  }
  for (const cab of source.cabinets) {
    for (const row of cab.rows) {
      if (row.ed !== 'open') tokens.push({ kind: '撤下排头表头', value: row.name });
      for (const td of row.tds) {
        if (td.ed === 'desk') {
          if (td.owner) tokens.push({ kind: '内校字模号', value: td.owner });
          if (td.text) tokens.push({ kind: '内校字模正文', value: td.text });
        }
      }
    }
  }
  return tokens;
}

export function verifyEdition({ html, bytes, source, plan }) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });

  add('UTF-8 字节数 <= 10KiB', bytes <= EDITION_LIMIT_BYTES, `${bytes} / ${EDITION_LIMIT_BYTES}`);
  add('完整 HTML 文档且声明 charset=utf-8', /^<!doctype html>/i.test(html.trimStart()) && /<meta charset="utf-8">/i.test(html));
  add('不含脚本（无 script / 事件属性）', !/<script[\s>]/i.test(html) && !/\son[a-z]+\s*=/i.test(html));

  const root = parseHtml(html);
  const tables = findTables(root);
  add('恰好一张静态表格', tables.length === 1, `tables=${tables.length}`);

  let reader = null;
  let mismatch = null;
  if (tables.length === 1) {
    reader = readTable(tables[0]);
    const expected = expectedReaderResult(plan);
    mismatch = deepEqualMatrix(reader, expected);
    add('禁脚本读表结果与制版计划逐格一致', mismatch === null, mismatch ?? `${reader.cabinets.reduce((n, c) => n + c.rows.length, 0)} 排 × ${reader.scales.length} 刻度`);
  }

  const leaks = [];
  for (const t of forbiddenTokens(source)) {
    if (html.includes(t.value)) leaks.push(t);
  }
  add('无内校字模号/正文/已撤表头流出', leaks.length === 0, leaks.map((t) => `${t.kind}:${t.value}`).join('；'));

  // Positive contract: every public header is present exactly as specified.
  const scaleHeaders = reader ? reader.scales : [];
  const missingScales = plan.keepScales.map((s) => s.name).filter((n) => !scaleHeaders.includes(n));
  add('公开刻度表头齐全且次序继承', missingScales.length === 0, missingScales.join(','));

  const rowHeads = reader ? reader.cabinets.flatMap((c) => c.rows.map((r) => `${c.label}/${r.head}`)) : [];
  const expectedHeads = plan.cabinets.flatMap((c) => c.keepRows.map((r) => `${c.name}/${r.name}`));
  const missingRows = expectedHeads.filter((h) => !rowHeads.includes(h));
  add('公开排头齐全且次序继承', missingRows.length === 0, missingRows.join(','));

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    bytes,
    limit: EDITION_LIMIT_BYTES,
    scaleCount: plan.keepScales.length,
    rowCount: plan.cabinets.reduce((n, c) => n + c.KR, 0),
    cabinetCount: plan.cabinets.length,
    blankAnchors: plan.cabinets.reduce((n, c) => n + c.anchors.filter((a) => a.mold.ed === 'desk').length, 0),
    checks,
    leaks,
    reader,
  };
}
