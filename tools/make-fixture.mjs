// 生成一个“同格式新试印”自造卷 fixtures/demo（含嵌套区段、未映射间隙、😀 非基本平面字符行）。
// 生成后立即用 src/core.js 核算并断言预期清单；这是本应用自有的夹具，不改动 sample/。
// 运行：node tools/make-fixture.mjs
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRoll } from '../src/core.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'fixtures', 'demo');

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n) {
  let v = (Math.abs(n) << 1) | (n < 0 ? 1 : 0);
  let out = '';
  for (;;) {
    let digit = v & 0x1f;
    v >>= 5;
    if (v > 0) digit |= 0x20;
    out += B64[digit];
    if (v === 0) break;
  }
  return out;
}
const fld = (...xs) => xs.map(vlq).join('');

/** 以绝对逻辑列/源位置构造 SourceMap mappings（内部维护 VLQ 增量状态）。 */
class MapBuilder {
  constructor(sources) { this.sources = sources; this.lines = []; this.gc = 0; this.si = 0; this.sl = 0; this.sc = 0; }
  line() { this.lines.push([]); this.gc = 0; }
  /** genOnly: 仅生成列段；否则给出来源行列（绝对）。 */
  seg(genCol, src = null, sl = 0, sc = 0) {
    const fields = [fld(genCol - this.gc)];
    this.gc = genCol;
    if (src !== null) {
      fields.push(fld(src - this.si), fld(sl - this.sl), fld(sc - this.sc));
      this.si = src; this.sl = sl; this.sc = sc;
    }
    this.lines[this.lines.length - 1].push(fields.join(''));
  }
  build(file) {
    return JSON.stringify({ version: 3, file, sources: this.sources, sourcesContent: this.sourcesContent || null, names: [], mappings: this.lines.map((l) => l.join(',')).join(';') });
  }
}

/** 构造带 😀 行首块注释的脚本：每行 UTF-16 长度 = 6（注释定界符加 emoji 共 6 码元）+ pad。 */
function scriptLine(pad) { return `/*😀*/${'x'.repeat(pad)}`; }

function layout(text) {
  const out = []; let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') { out.push({ start, len: i - start }); start = i + 1; }
  }
  out.push({ start, len: text.length - start });
  return out;
}

const SOURCE = [
  'export const p00 = 0;\n',
  'export const p01 = 1;\n',
  'export const p02 = 2;\n',
  'export const p03 = 3;\n',
].join('');

// a.js：两行脚本（pad=20 → 每行 UTF-16 长度 26），映射到 demo-plate.ts 的 0/1 行各两列，
// 中间插入一个仅生成列段（未映射间隙）。
const aScript = [scriptLine(20), scriptLine(20)].join('\n');
const aLayout = layout(aScript); // line0 {start:0,len:26}, line1 {start:27,len:26}
function aMap(oldBuild) {
  const mb = new MapBuilder(['demo-plate.ts']);
  mb.sourcesContent = [SOURCE];
  // 第 0 生成行：g0 → 源 0.2；g6 仅生成列（间隙）；g12 → 源 0.8
  mb.line();
  mb.seg(0, 0, 0, 2);
  mb.seg(6); // 无来源
  mb.seg(12, 0, 0, 8);
  // 第 1 生成行：g0 → 源 1.3（源列状态 8 → 3，增量 -5）；g8 间隙；g14 → 源 1.9（3 → 9）
  mb.line();
  mb.seg(0, 0, 1, 3);
  mb.seg(8);
  mb.seg(14, 0, 1, 9);
  return mb.build(oldBuild ? 'a-old.js' : 'a-new.js');
}

// b.js：单行脚本（pad=30 → UTF-16 长度 36），映射到源第 3 行两个列；旧/新构建列不同。
const bScript = scriptLine(30);
function bMap(colA, colB) {
  const mb = new MapBuilder(['demo-plate.ts']);
  mb.sourcesContent = [SOURCE];
  mb.line();
  mb.seg(0, 0, 3, colA);
  mb.seg(10);
  mb.seg(20, 0, 3, colB);
  return mb.build('b.js');
}
const zScript = '/*zero*/ const z = 0;\n';
const zMap = JSON.stringify({ version: 3, file: 'z.js', sources: ['demo-plate.ts'], names: [], mappings: 'A' });

const manifest = {
  builds: [
    [ // 旧版
      { script: 'e0/z.js', map: 'e0/z.js.map', ranges: [[0, zScript.length, 0]] },
      { script: 'e0/a.js', map: 'e0/a.js.map',
        // 外层基线 0；第 0 行整体 [0,27) 次数 1；第 1 行 [27,53) 次数 1
        ranges: [[0, aScript.length, 0], [0, aLayout[0].start + aLayout[0].len + 1, 1], [aLayout[1].start, aScript.length, 1]] },
      { script: 'e0/b.js', map: 'e0/b.js.map', ranges: [[0, bScript.length, 1]] },
    ],
    [ // 新版
      { script: 'e1/z.js', map: 'e1/z.js.map', ranges: [[0, zScript.length, 0]] },
      { script: 'e1/a.js', map: 'e1/a.js.map',
        // 只命中第 0 行前 12 码元（@0.2 段 [0,6) 开火；@0.8 段 [12,26) 不开火）
        // 与第 1 行 [40,53)（@1.9 段 [41,53) 开火，@1.3 段 [27,35) 不开火）
        ranges: [[0, aScript.length, 0], [0, 12, 1], [40, aScript.length, 1]] },
      { script: 'e1/b.js', map: 'e1/b.js.map', ranges: [[0, bScript.length, 1]] },
    ],
  ],
};

const files = {
  'input.json': JSON.stringify(manifest, null, 2),
  'e0/z.js': zScript, 'e0/z.js.map': zMap,
  'e0/a.js': aScript, 'e0/a.js.map': aMap(true),
  'e0/b.js': bScript, 'e0/b.js.map': bMap(1, 4),   // 旧：@3.1 @3.4
  'e1/z.js': zScript, 'e1/z.js.map': zMap,
  'e1/a.js': aScript, 'e1/a.js.map': aMap(false),
  'e1/b.js': bScript, 'e1/b.js.map': bMap(2, 5),   // 新：@3.2 @3.5
};

await rm(dir, { recursive: true, force: true });
await mkdir(path.join(dir, 'e0'), { recursive: true });
await mkdir(path.join(dir, 'e1'), { recursive: true });
for (const [rel, content] of Object.entries(files)) {
  await writeFile(path.join(dir, rel), content, 'utf8');
}

// 自校验：用核心引擎核算夹具
const readText = async (rel) => files[rel];
const result = await computeRoll(manifest, readText, { manifestBytes: Buffer.byteLength(files['input.json']) });
const expectAdded = ['demo-plate.ts@3.2', 'demo-plate.ts@3.5'];
const expectRetired = ['demo-plate.ts@0.8', 'demo-plate.ts@1.3', 'demo-plate.ts@3.1', 'demo-plate.ts@3.4'];
const expectOld = ['demo-plate.ts@0.2', 'demo-plate.ts@0.8', 'demo-plate.ts@1.3', 'demo-plate.ts@1.9', 'demo-plate.ts@3.1', 'demo-plate.ts@3.4'];
const expectNew = ['demo-plate.ts@0.2', 'demo-plate.ts@1.9', 'demo-plate.ts@3.2', 'demo-plate.ts@3.5'];
const eq = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
if (!eq(result.added, expectAdded) || !eq(result.retired, expectRetired)
    || !eq(result.oldKeys, expectOld) || !eq(result.newKeys, expectNew)) {
  console.error('夹具自校验失败：');
  console.error('added  ', result.added, 'expect', expectAdded);
  console.error('retired', result.retired, 'expect', expectRetired);
  console.error('old    ', result.oldKeys);
  console.error('new    ', result.newKeys);
  process.exit(1);
}
await writeFile(path.join(dir, 'expected.json'), JSON.stringify({ added: expectAdded, retired: expectRetired }, null, 2) + '\n');
const total = Object.values(files).reduce((s, t) => s + Buffer.byteLength(t), 0);
console.log(`fixtures/demo 已生成并通过核心自校验：added=${result.added.length} retired=${result.retired.length}；夹具正文合计 ${total} 字节`);
