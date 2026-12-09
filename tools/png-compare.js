// Decode reference frame-02.png and our freshly encoded PNG, compare grayscale pixels to frame-01.raw.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function decodePng(file) {
  const buf = fs.readFileSync(file);
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idats = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idats.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  const bpp = channels * (bitDepth / 8);
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[pos++];
      const a = x >= bpp ? out[rowStart + x - bpp] : 0;
      const b = y > 0 ? out[rowStart - stride + x] : 0;
      const c = (y > 0 && x >= bpp) ? out[rowStart - stride + x - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = rawByte; break;
        case 1: v = rawByte + a; break;
        case 2: v = rawByte + b; break;
        case 3: v = rawByte + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          v = rawByte + pr; break;
        }
        default: throw new Error('bad filter ' + filter);
      }
      out[rowStart + x] = v & 0xff;
    }
  }
  return { width, height, colorType, bpp, pixels: out };
}

const root = process.argv[2] || '.';
const ref = decodePng(path.join(root, 'sample/record-A/frame-02.png'));
const mine = decodePng(process.argv[3]);
const raw = fs.readFileSync(path.join(root, 'sample/record-A/frame-01.raw'));
console.log('ref png', ref.width + 'x' + ref.height, 'colorType', ref.colorType);
console.log('our png', mine.width + 'x' + mine.height, 'colorType', mine.colorType);

let mism = 0;
for (let i = 0; i < raw.length; i++) {
  // 参考 PNG 是 RGBA，取 R 通道；我们的也是 RGBA
  const refGray = ref.pixels[i * 4];
  const myGray = mine.pixels[i * 4];
  if (refGray !== raw[i] || myGray !== raw[i]) { if (mism < 5) console.log('px mismatch at', i, raw[i], refGray, myGray); mism++; }
  if (mine.pixels[i * 4 + 3] !== 255) { console.log('alpha not opaque at', i); process.exit(1); }
}
console.log(mism === 0 ? '像素逐点一致：两 PNG 的灰度均等于原始面阵，alpha 全不透明' : ('mismatches=' + mism));
process.exit(mism ? 1 : 0);
