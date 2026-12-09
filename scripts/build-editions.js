#!/usr/bin/env node
// Build dist/edition-a.html and dist/edition-b.html from the real sample rolls.
import { writeDist } from '../src/build.js';
import { EDITION_LIMIT_BYTES } from '../src/verify.js';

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
