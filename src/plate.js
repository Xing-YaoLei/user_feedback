// Core plate-making transform for 铸字柜 (type cabinet) cell books.
//
// Input : the original 格册 HTML (sample/<roll>/casting.html) with
//         <col data-name="刻度NN" data-ed="open|desk">,
//         <tbody aria-label="柜N">,
//         <tr data-name="排N.M" data-ed="open|desk"> and
//         <td data-owner="gNxXyY" data-ed="open|desk" colspan rowspan>字模…</td>.
//
// Rule (sample/说明.md):
//   * Issue only open rows and open scales, preserving original order.
//   * A public coordinate is attributed to the PHYSICAL mold covering it in
//     the original full grid; where that mold starts never changes its status.
//   * A mold marked desk (内校) leaves the covered public positions in place
//     but empty (no data-owner, no text).
//   * Colspan/rowspan are recomputed on the reduced open-row x open-scale
//     grid, so cross-row/cross-column ownership stays correct after the
//     internal-proof lanes are withdrawn.

import { parseHtml, children, textContent } from './table.js';

export function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(s) {
  return escapeText(s).replace(/"/g, '&quot;');
}

function numAttr(node, name, fallback) {
  const v = Number.parseInt(node.attrs?.[name] ?? '', 10);
  return Number.isFinite(v) ? v : fallback;
}

// Parse the original casting book into a plain data model.
export function loadSource(html) {
  const root = parseHtml(html);
  const tables = root.children.filter((n) => n.tag === 'table');
  const table = tables[0];
  if (!table) throw new Error('原格册中找不到 <table>');

  const scales = children(table, 'col').map((col, index) => ({
    name: col.attrs['data-name'] ?? `刻度${String(index).padStart(2, '0')}`,
    ed: col.attrs['data-ed'] ?? 'open',
    index,
  }));

  const cabinets = children(table, 'tbody').map((tb) => {
    const name = tb.attrs['aria-label'] ?? '';
    const rows = children(tb, 'tr').map((tr) => {
      const rowName = tr.attrs['data-name'] ?? '';
      const ed = tr.attrs['data-ed'] ?? 'open';
      const tds = children(tr, 'td').map((td) => {
        const rowspanRaw = td.attrs.rowspan ?? '1';
        const rowspanZero = rowspanRaw === '0';
        return {
          owner: td.attrs['data-owner'] ?? null,
          ed: td.attrs['data-ed'] ?? 'open',
          text: textContent(td).trim(),
          colspan: numAttr(td, 'colspan', 1),
          rowspanZero,
          rowspan: rowspanZero ? 0 : numAttr(td, 'rowspan', 1),
        };
      });
      return { name: rowName, ed, tds };
    });
    return { name, rows };
  });

  return { scales, cabinets };
}

const isPublic = (ed) => ed === 'open';

/**
 * Build the publication plan.
 * Returns kept scales/rows plus one anchor per surviving mold rectangle in the
 * reduced grid, and an expected expanded matrix for independent readers.
 */
export function buildPlan(source) {
  const keepScales = source.scales
    .map((s, origIndex) => ({ ...s, origIndex }))
    .filter((s) => isPublic(s.ed));

  const planCabinets = source.cabinets.map((cab) => {
    const R = cab.rows.length;
    const C = source.scales.length;

    // Physical occupancy grid: grid[r][c] = mold record covering that cell.
    const grid = Array.from({ length: R }, () => new Array(C).fill(null));
    const molds = [];

    cab.rows.forEach((row, ri) => {
      let c = 0;
      for (const td of row.tds) {
        while (c < C && grid[ri][c]) c += 1;
        const cs = td.colspan;
        // rowspan="0" means "until the last row of this cabinet" (never cross cabinet).
        const rs = td.rowspanZero ? R - ri : td.rowspan;
        const mold = { ...td, r0: ri, c0: c, rs, cs };
        for (let dr = 0; dr < rs; dr += 1) {
          for (let dc = 0; dc < cs; dc += 1) {
            const rr = ri + dr;
            const cc = c + dc;
            if (rr >= 0 && rr < R && cc >= 0 && cc < C) grid[rr][cc] = mold;
          }
        }
        molds.push(mold);
        c += cs;
      }
    });

    const keepRows = cab.rows
      .map((r, origIndex) => ({ name: r.name, ed: r.ed, origIndex }))
      .filter((r) => isPublic(r.ed));

    const KR = keepRows.length;
    const KC = keepScales.length;
    const anchorAt = Array.from({ length: KR }, () => new Array(KC).fill(null));
    const coverAt = Array.from({ length: KR }, () => new Array(KC).fill(null));
    const anchors = [];

    for (const mold of molds) {
      const riList = [];
      keepRows.forEach((kr, i) => {
        if (kr.origIndex >= mold.r0 && kr.origIndex < mold.r0 + mold.rs) riList.push(i);
      });
      const ciList = [];
      keepScales.forEach((ks, j) => {
        if (ks.origIndex >= mold.c0 && ks.origIndex < mold.c0 + mold.cs) ciList.push(j);
      });
      // A mold whose whole rectangle lies in withdrawn lanes issues nothing.
      if (riList.length === 0 || ciList.length === 0) continue;

      const anchor = {
        mold,
        ri: riList[0],
        ci: ciList[0],
        rowspan: riList.length,
        colspan: ciList.length,
      };
      if (anchorAt[anchor.ri][anchor.ci]) {
        throw new Error(`合并格锚点冲突: ${cab.name} ${keepRows[anchor.ri].name} ${keepScales[anchor.ci].name}`);
      }
      anchorAt[anchor.ri][anchor.ci] = anchor;
      for (const i of riList) {
        for (const j of ciList) {
          if (coverAt[i][j]) throw new Error(`公开格被重复归属: ${cab.name} ${keepRows[i].name} ${keepScales[j].name}`);
          coverAt[i][j] = anchor;
        }
      }
      anchors.push(anchor);
    }

    // Every public coordinate must be covered by exactly one physical mold.
    const expected = [];
    for (let i = 0; i < KR; i += 1) {
      const rowCells = [];
      for (let j = 0; j < KC; j += 1) {
        const a = coverAt[i][j];
        if (!a) {
          throw new Error(`公开格缺少物理字模覆盖: ${cab.name} ${keepRows[i].name} ${keepScales[j].name}`);
        }
        rowCells.push(a.mold.ed === 'open'
          ? { owner: a.mold.owner, text: a.mold.text }
          : { owner: '', text: '' });
      }
      expected.push({ head: keepRows[i].name, cells: rowCells });
    }

    return {
      name: cab.name,
      keepRows,
      keepScales,
      anchors,
      anchorAt,
      KR,
      KC,
      expected,
      physicalRows: R,
      physicalScales: C,
      deskRows: cab.rows.filter((r) => !isPublic(r.ed)).map((r) => r.name),
      deskScales: source.scales.filter((s) => !isPublic(s.ed)).map((s) => s.name),
    };
  });

  return { keepScales, cabinets: planCabinets };
}

// Serialize the plan into the contract static table (compact, no script).
export function renderTable(plan) {
  const out = ['<table><thead><tr><td></td>'];
  for (const s of plan.keepScales) {
    out.push(`<th scope="col">${escapeText(s.name)}</th>`);
  }
  out.push('</tr></thead>');

  for (const cab of plan.cabinets) {
    out.push(`<tbody aria-label="${escapeAttr(cab.name)}">`);
    for (let i = 0; i < cab.KR; i += 1) {
      out.push(`<tr><th scope="row">${escapeText(cab.keepRows[i].name)}</th>`);
      for (let j = 0; j < cab.KC; j += 1) {
        const a = cab.anchorAt[i][j];
        if (!a) continue; // covered by a merge started earlier
        const { mold } = a;
        if (mold.ed === 'open') {
          out.push(
            `<td colspan="${a.colspan}" rowspan="${a.rowspan}" data-owner="${escapeAttr(mold.owner)}">${escapeText(mold.text)}</td>`,
          );
        } else {
          // 内校字模覆盖的位置仍占原位：保留合并 footprint，但不留号、不留字。
          out.push(`<td colspan="${a.colspan}" rowspan="${a.rowspan}"></td>`);
        }
      }
      out.push('</tr>');
    }
    out.push('</tbody>');
  }
  out.push('</table>');
  return out.join('');
}

// Full coordinate matrix the publisher expects a conforming reader to obtain.
export function expectedReaderResult(plan) {
  return {
    scales: plan.keepScales.map((s) => s.name),
    cabinets: plan.cabinets.map((cab) => ({
      label: cab.name,
      rows: cab.expected.map((r) => ({ head: r.head, cells: r.cells })),
    })),
  };
}
