// 构造一个规格相同但第 0 带有效片秩不足的卷，写到独立临时数据根（不触碰 sample/data）。
// 用法：node tools/make-broken-roll.js <tmpDataRoot>
const fs = require('fs');
const path = require('path');

const srcRoot = path.join(__dirname, '..', 'data', 'A');
const outRoot = path.join(process.argv[2], 'C');
fs.mkdirSync(path.join(outRoot, 'plate'), { recursive: true });
const cat = JSON.parse(fs.readFileSync(path.join(srcRoot, 'input.json'), 'utf8'));

// 第 0 带只保留 mask 1 和 mask 3（相关，秩 1），其余全部标缺盘；其余带原样。
cat.stripes[0] = cat.stripes[0].map((p) => (p.mask === 1 || p.mask === 3) ? p : { ...p, available: false });
fs.writeFileSync(path.join(outRoot, 'input.json'), JSON.stringify(cat));
for (const p of cat.stripes.flat()) {
  if (p.available) {
    fs.copyFileSync(path.join(srcRoot, p.path), path.join(outRoot, p.path));
  }
}
console.log('broken roll C ->', outRoot);
