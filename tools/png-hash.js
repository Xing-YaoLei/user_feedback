'use strict';
// 最小 PNG 解码器（8-bit，非隔行，支持多 IDAT），用于核对 receipt 的哈希口径。
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');

function decodePNG(file) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not png');
  let p = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    p += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = channels; // bitDepth 8
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let rp = 0;
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const lineStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[rp++];
      const a = x >= bpp ? out[lineStart + x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = rawByte; break;
        case 1: v = (rawByte + a) & 255; break;
        case 2: v = (rawByte + b) & 255; break;
        case 3: v = (rawByte + ((a + b) >> 1)) & 255; break;
        case 4: {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          v = (rawByte + pr) & 255;
          break;
        }
        default: throw new Error('bad filter ' + filter);
      }
      out[lineStart + x] = v;
    }
    out.copy(prev, 0, lineStart, lineStart + stride);
  }
  return { width, height, channels, rgba: out };
}

for (const name of ['frame-01', 'frame-02', 'frame-03', 'frame-04']) {
  const img = decodePNG(`sample/record-A/${name}.png`);
  const gray = Buffer.alloc(img.width * img.height);
  let opaque = true, equal = true;
  for (let i = 0; i < gray.length; i++) {
    const r = img.rgba[i * 4], g = img.rgba[i * 4 + 1], b = img.rgba[i * 4 + 2], a = img.rgba[i * 4 + 3];
    gray[i] = r;
    if (!(r === g && g === b)) equal = false;
    if (a !== 255) opaque = false;
  }
  console.log(name, img.width + 'x' + img.height,
    'graySHA=', crypto.createHash('sha256').update(gray).digest('hex'),
    'rgbaSHA=', crypto.createHash('sha256').update(img.rgba).digest('hex'),
    'equal=', equal, 'opaque=', opaque);
}
