// One-off inspection of the sample rolls: availability, stale blocks, rank checks.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = process.argv[2];
for (const roll of ['A', 'B']) {
  const d = JSON.parse(fs.readFileSync(path.join(root, roll, 'input.json'), 'utf8'));
  console.log('roll', roll, 'stripes', d.stripes.length,
    'blockBytes', d.blockBytes, 'width', d.width);
  let unavail = 0, missing = 0, ok = 0, stale = 0;
  const staleList = [];
  d.stripes.forEach((stripe, si) => {
    for (const p of stripe) {
      const fp = path.join(root, roll, p.path);
      if (!p.available) {
        unavail++;
        if (!fs.existsSync(fp)) missing++;
        continue;
      }
      if (!fs.existsSync(fp)) { console.log('  available but file missing:', p.path); continue; }
      const h = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
      if (h === p.sha) ok++;
      else { stale++; staleList.push([si, p.path, p.mask]); }
    }
  });
  console.log('  unavailable', unavail, '(no file:', missing, ') valid', ok, 'stale', stale);
  console.log('  stale:', JSON.stringify(staleList));
}
