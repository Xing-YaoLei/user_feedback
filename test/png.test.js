'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { encodePNG, crc32, adler32 } = require('../src/lib/png.js');

// 与 tools/png-hash.js 同构的最小解码器，仅用于回读自测
function decodeRGBA(buf) {
  let p = 8;
  let width = 0, height = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, '位深应为 8');
      assert.equal(data[9], 6, '颜色类型应为 RGBA(6)');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    p += 12 + len;
  }
  const channels = 4;
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(height * stride);
  let rp = 0;
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    assert.equal(filter, 0, '自测 PNG 只用 filter=0');
    const ls = y * stride;
    raw.copy(out, ls, rp, rp + stride);
    rp += stride;
    out.copy(prev, 0, ls, ls + stride);
  }
  return { width, height, rgba: out };
}

test('crc32 与 adler32 产出已知校验值', () => {
  const bytes9 = new Uint8Array('123456789'.split('').map((c) => c.charCodeAt(0)));
  const wiki = new Uint8Array('Wikipedia'.split('').map((c) => c.charCodeAt(0)));
  assert.equal(crc32(bytes9), 0xCBF43926);
  assert.equal(adler32(wiki), 0x11E60398);
});

test('encodePNG：原尺寸、RGBA 相等且不透明，可被解码还原灰度', async () => {
  const gray = new Uint8Array([0, 1, 2, 255, 128, 64]);
  const w = 3, h = 2;
  const bytes = await encodePNG(gray, w, h);
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const img = decodeRGBA(Buffer.from(bytes));
  assert.equal(img.width, w);
  assert.equal(img.height, h);
  for (let i = 0; i < gray.length; i++) {
    assert.equal(img.rgba[i * 4], gray[i]);
    assert.equal(img.rgba[i * 4 + 1], gray[i]);
    assert.equal(img.rgba[i * 4 + 2], gray[i]);
    assert.equal(img.rgba[i * 4 + 3], 255);
  }
});

test('encodePNG：尺寸不符时抛错', async () => {
  await assert.rejects(() => encodePNG(new Uint8Array(3), 2, 2), /不符/);
});
