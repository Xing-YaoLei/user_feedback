// Minimal, dependency-free HTML parser and script-disabled table reader.
// The published editions are plain static HTML tables; this module parses the
// serialized bytes the same way a no-script table reader would: it builds the
// DOM-ish tree, then expands colspan/rowspan onto a physical grid.

const VOID_TAGS = new Set([
  'meta', 'link', 'br', 'img', 'hr', 'input', 'col', 'area', 'base',
  'embed', 'source', 'track', 'wbr',
]);

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  copy: '©', reg: '®', deg: '°', '…': '…',
};

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X'
        ? parseInt(e.slice(2), 16)
        : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, e) ? NAMED_ENTITIES[e] : whole;
  });
}

export function parseAttrs(attrStr) {
  const attrs = {};
  if (!attrStr) return attrs;
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;
  let m;
  while ((m = re.exec(attrStr))) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

// Parse an HTML document or fragment into a lightweight node tree.
// Text nodes are { tag: '#text', text }.
export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+/g;
  let m;
  while ((m = tokenRe.exec(html))) {
    const tok = m[0];
    if (tok.startsWith('<!--') || tok.startsWith('<!')) continue;
    if (tok[0] === '<') {
      const closing = tok[1] === '/';
      const selfClose = tok.endsWith('/>');
      const inner = closing ? tok.slice(2, -1) : tok.slice(1, selfClose ? -2 : -1);
      const sp = inner.search(/[\s/]/);
      const tag = (sp === -1 ? inner : inner.slice(0, sp)).toLowerCase();
      const attrStr = sp === -1 ? '' : inner.slice(sp + 1);
      if (closing) {
        for (let i = stack.length - 1; i > 0; i -= 1) {
          if (stack[i].tag === tag) {
            stack.length = i;
            break;
          }
        }
      } else {
        const node = { tag, attrs: parseAttrs(attrStr), children: [] };
        stack[stack.length - 1].children.push(node);
        if (!selfClose && !VOID_TAGS.has(tag)) stack.push(node);
      }
    } else {
      stack[stack.length - 1].children.push({ tag: '#text', text: decodeEntities(tok) });
    }
  }
  return root;
}

export function children(node, tag) {
  return node ? node.children.filter((c) => c.tag === tag) : [];
}

export function firstChild(node, tag) {
  return node ? node.children.find((c) => c.tag === tag) ?? null : null;
}

export function textContent(node) {
  if (!node) return '';
  if (node.tag === '#text') return node.text;
  let out = '';
  for (const c of node.children) out += textContent(c);
  return out;
}

export function findAll(node, tag, acc = []) {
  for (const c of node.children ?? []) {
    if (c.tag === tag) acc.push(c);
    if (c.children) findAll(c, tag, acc);
  }
  return acc;
}

export function findTables(root) {
  return findAll(root, 'table');
}

const intAttr = (node, name, fallback = 1) => {
  const v = Number.parseInt(node.attrs?.[name] ?? '', 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};

/**
 * Read a published table the way a script-disabled reader does.
 *
 * Returns:
 * {
 *   scales: string[],                      // th[scope=col] texts, physical order
 *   cabinets: [{
 *     label: string,                       // tbody aria-label
 *     rows: [{ head: string, cells: [{ owner: string, text: string }] }]
 *   }]
 * }
 *
 * The row-header th[scope=row] is the row's 排头; data td spans are expanded
 * onto the scale grid so every public coordinate yields the covering mold.
 */
export function readTable(tableNode) {
  const scales = [];
  const thead = firstChild(tableNode, 'thead');
  const headerRows = thead ? children(thead, 'tr') : [];
  for (const tr of headerRows) {
    for (const th of children(tr, 'th')) {
      if (th.attrs.scope === 'col') scales.push(textContent(th).trim());
    }
  }
  const KC = scales.length;
  const cabinets = [];
  for (const tb of children(tableNode, 'tbody')) {
    const label = tb.attrs['aria-label'] ?? '';
    const grid = [];
    const rows = [];
    let ri = 0;
    for (const tr of children(tb, 'tr')) {
      if (!grid[ri]) grid[ri] = new Array(KC).fill(null);
      const rowTh = children(tr, 'th').find((th) => th.attrs.scope === 'row');
      const head = rowTh ? textContent(rowTh).trim() : '';
      let c = 0;
      for (const td of children(tr, 'td')) {
        while (c < KC && grid[ri][c]) c += 1;
        const cs = intAttr(td, 'colspan', 1);
        const rs = intAttr(td, 'rowspan', 1);
        const cell = { owner: td.attrs['data-owner'] ?? '', text: textContent(td).trim() };
        for (let dr = 0; dr < rs; dr += 1) {
          for (let dc = 0; dc < cs; dc += 1) {
            const rr = ri + dr;
            const cc = c + dc;
            if (cc < KC) {
              if (!grid[rr]) grid[rr] = new Array(KC).fill(null);
              if (!grid[rr][cc]) grid[rr][cc] = cell;
            }
          }
        }
        c += cs;
      }
      rows.push({ head, ri });
      ri += 1;
    }
    cabinets.push({
      label,
      rows: rows.map((r) => ({
        head: r.head,
        cells: (grid[r.ri] ?? new Array(KC).fill(null)).map((x) => x ?? { owner: '', text: '' }),
      })),
    });
  }
  return { scales, cabinets };
}

// Flatten the reader result into a coordinate lookup keyed by cabinet/row/scale.
export function coordinateIndex(read) {
  const map = new Map();
  for (const cab of read.cabinets) {
    cab.rows.forEach((row, i) => {
      row.cells.forEach((cell, j) => {
        map.set(`${cab.label}\u0000${row.head}\u0000${read.scales[j]}`, cell);
      });
    });
  }
  return map;
}

export function readCell(read, cabinet, rowHead, scale) {
  return coordinateIndex(read).get(`${cabinet}\u0000${rowHead}\u0000${scale}`) ?? null;
}
