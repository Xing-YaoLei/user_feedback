/*
 * 一次性导卷脚本：把源卷目录（如 sample/A、sample/B）原样复制到 data/ 下。
 * 只复制 input.json 与 plate/*.bin，不改动源目录；重复运行会覆盖为相同字节。
 * 用法：node tools/import-rolls.js <源目录> [卷名...]
 */
'use strict';
const fs = require('fs');
const path = require('path');

const src = path.resolve(process.argv[2] || 'sample');
const names = process.argv.slice(3);
const destRoot = path.join(__dirname, '..', 'data');
fs.mkdirSync(destRoot, { recursive: true });

const rolls = names.length ? names : fs.readdirSync(src, { withFileTypes: true })
  .filter((d) => d.isDirectory() && fs.existsSync(path.join(src, d.name, 'input.json')))
  .map((d) => d.name);

for (const name of rolls) {
  const from = path.join(src, name);
  const to = path.join(destRoot, name);
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.join(to, 'plate'), { recursive: true });
  fs.copyFileSync(path.join(from, 'input.json'), path.join(to, 'input.json'));
  const plate = path.join(from, 'plate');
  for (const f of fs.readdirSync(plate)) {
    if (f.endsWith('.bin')) fs.copyFileSync(path.join(plate, f), path.join(to, 'plate', f));
  }
  const n = fs.readdirSync(path.join(to, 'plate')).length;
  console.log('imported roll', name, '->', to, '(' + n + ' plates)');
}
