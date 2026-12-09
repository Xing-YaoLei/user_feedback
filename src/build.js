// Node-side build: load each provided roll, run the transform, render the
// standalone edition and verify it. Also writes dist/edition-<roll>.html.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSource, buildPlan, renderTable } from './plate.js';
import { renderEditionDocument } from './document.js';
import { verifyEdition, EDITION_LIMIT_BYTES } from './verify.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DIST_DIR = path.join(ROOT, 'dist');

export const ROLLS = {
  A: { key: 'A', label: 'A卷', sourceRel: path.join('sample', 'A', 'casting.html') },
  B: { key: 'B', label: 'B卷', sourceRel: path.join('sample', 'B', 'casting.html') },
};

export function normalizeRoll(roll) {
  const key = String(roll ?? 'A').toUpperCase();
  if (!ROLLS[key]) throw new Error(`未知卷别: ${roll}（仅支持 A / B）`);
  return key;
}

export async function buildEdition(roll) {
  const key = normalizeRoll(roll);
  const spec = ROLLS[key];
  const sourceHtml = await readFile(path.join(ROOT, spec.sourceRel), 'utf8');
  const source = loadSource(sourceHtml);
  const plan = buildPlan(source);
  const tableHtml = renderTable(plan);
  const rowCount = plan.cabinets.reduce((n, c) => n + c.KR, 0);
  const html = renderEditionDocument({
    rollKey: spec.key,
    rollLabel: spec.label,
    tableHtml,
    scaleCount: plan.keepScales.length,
    rowCount,
  });
  const bytes = Buffer.byteLength(html, 'utf8');
  const report = verifyEdition({ html, bytes, source, plan });
  return { key, spec, html, tableHtml, bytes, source, plan, report };
}

export async function writeDist() {
  await mkdir(DIST_DIR, { recursive: true });
  const out = [];
  for (const key of Object.keys(ROLLS)) {
    const edition = await buildEdition(key);
    const file = path.join(DIST_DIR, `edition-${key.toLowerCase()}.html`);
    await writeFile(file, edition.html, 'utf8');
    out.push({ key, file, bytes: edition.bytes, report: edition.report });
  }
  // Canonical, double-clickable six-cabinet book at the project root (A roll,
  // whose table is byte-identical to the recorded golden sample).
  const rootEdition = await buildEdition('A');
  await writeFile(path.join(ROOT, 'edition.html'), rootEdition.html, 'utf8');
  return out;
}

// Run as `node scripts/build-editions.js` (or npm run build).
const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  const built = await writeDist();
  let failed = false;
  for (const b of built) {
    const r = b.report;
    console.log(`dist/edition-${b.key.toLowerCase()}.html  ${b.bytes} / ${EDITION_LIMIT_BYTES} bytes  ${r.ok ? 'PASS' : 'FAIL'}`);
    for (const c of r.checks) {
      if (!c.ok) {
        failed = true;
        console.error(`  ✗ ${c.name}: ${c.detail}`);
      }
    }
  }
  if (failed) process.exit(1);
}
