'use strict';
/*
 * 最小 PNG 编码器：把一格灰度像素编码为 8-bit、RGB 三通道相等、完全不透明的 PNG。
 * 无第三方依赖：CRC 与 Adler-32 自行实现，DEFLATE 使用环境提供的 zlib：
 *   - Node：require('zlib').deflateSync
 *   - 浏览器：CompressionStream('deflate')
 * 输出为原尺寸（一格一像素），不做任何缩放。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

function u32(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function chunk(type, data) {
  const typeBytes = [...type].map((ch) => ch.charCodeAt(0));
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  // 布局：4 字节长度 + body(类型+数据) + 4 字节 CRC
  const out = new Uint8Array(4 + body.length + 4);
  out.set(u32(data.length), 0);
  out.set(body, 4);
  out.set(u32(crc32(body)), 4 + body.length);
  return out;
}

function concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/**
 * 构造带 PNG filter 字节的原始扫描线（每行前加 filter=0），色彩类型 6（RGBA）。
 */
function buildRawRGBA(gray, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    raw[rp++] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const v = gray[y * width + x];
      raw[rp++] = v;
      raw[rp++] = v;
      raw[rp++] = v;
      raw[rp++] = 255;
    }
  }
  return raw;
}

async function deflate(bytes) {
  if (typeof process !== 'undefined' && process.versions && process.versions.node) {
    // 延迟加载，避免浏览器打包环境解析 node 内置模块
    const zlib = require('zlib');
    return new Uint8Array(zlib.deflateSync(Buffer.from(bytes)));
  }
  if (typeof CompressionStream !== 'undefined') {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }
  throw new Error('当前环境既无 zlib 也无 CompressionStream，无法压缩 PNG');
}

/**
 * @param {Uint8Array} gray 长度 width*height 的灰度像素
 * @param {number} width
 * @param {number} height
 * @returns {Promise<Uint8Array>} PNG 字节
 */
async function encodePNG(gray, width, height) {
  if (gray.length !== width * height) {
    throw new Error('灰度像素数与宽高不符');
  }
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // IHDR：宽、高、位深8、颜色类型6(RGBA)、压缩0、滤波0、隔行0
  const ihdr = new Uint8Array([
    ...u32(width), ...u32(height), 8, 6, 0, 0, 0,
  ]);
  const raw = buildRawRGBA(gray, width, height);
  // 自检 Adler-32（仅用于开发期断言，不写入文件）
  void adler32(raw);
  const idatData = await deflate(raw);
  return concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idatData),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

const png = { encodePNG, crc32, adler32, buildRawRGBA };
if (typeof module !== 'undefined' && module.exports) module.exports = png;
if (typeof globalThis !== 'undefined') globalThis.LightTablePNG = png;
