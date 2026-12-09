// Reconstruct a roll from local data exactly like the browser does, write frame.raw + frame.png.
// 用法：node tools/reconstruct-local.js <roll> <outDir> [dataRoot]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const S = require('../lib/solver.js');
const PNG = require('../lib/png.js');

const roll = process.argv[2];
const outDir = process.argv[3];
const dataRoot = process.argv[4] || path.join(__dirname, '..', 'data');
const catalog = JSON.parse(fs.readFileSync(path.join(dataRoot, roll, 'input.json'), 'utf8'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

(async () => {
  const r = await S.reconstruct(catalog, async (plate) => {
    const fp = path.join(dataRoot, roll, plate.path);
    if (!fs.existsSync(fp)) return null;
    const buf = fs.readFileSync(fp);
    return sha(buf) === plate.sha ? new Uint8Array(buf) : null;
  });
  fs.mkdirSync(outDir, { recursive: true });
  if (r.stoppedAt !== null) {
    console.log('stopped at stripe', r.stoppedAt, '— no full frame');
    process.exit(2);
  }
  const g = S.frameGeometry(catalog);
  const rawPath = path.join(outDir, roll + '-frame.raw');
  const pngPath = path.join(outDir, roll + '-frame.png');
  fs.writeFileSync(rawPath, Buffer.from(r.frame));
  fs.writeFileSync(pngPath, Buffer.from(PNG.encodeGray(r.frame, g.width, g.height)));
  console.log('wrote', rawPath, r.frame.length, 'bytes');
  console.log('wrote', pngPath, fs.statSync(pngPath).size, 'bytes');
  console.log('sha256', sha(Buffer.from(r.frame)));
})();
