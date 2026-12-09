/*
 * 极简 PNG 编码（无外部依赖，浏览器与 Node 共用）。
 * 输入 8 位灰度面阵，输出 RGBA（color type 6）PNG，灰度三通道同值，alpha=255。
 * zlib 部分使用无压缩 DEFLATE stored block，纯 JS 实现 CRC32/adler32。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DarkFieldPNG = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function adler32(buf) {
    let a = 1, b = 0;
    const MOD = 65521;
    for (let i = 0; i < buf.length; i++) {
      a = (a + buf[i]) % MOD;
      b = (b + a) % MOD;
    }
    return ((b << 16) | a) >>> 0;
  }

  function chunk(type, data) {
    const len = data.length;
    const out = new Uint8Array(8 + len + 4); // 长度4 + 类型4 + 数据 + CRC4
    const dv = new DataView(out.buffer);
    dv.setUint32(0, len);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + len, crc32(out.subarray(4, 8 + len)));
    return out;
  }

  // 无压缩 DEFLATE：每块最多 65535 字节，zlib 头尾（CMF/FLG + adler32）。
  function zlibStore(data) {
    const nBlocks = Math.max(1, Math.ceil(data.length / 65535));
    const out = new Uint8Array(2 + nBlocks * 5 + data.length + 4);
    let p = 0;
    out[p++] = 0x78; // CMF
    out[p++] = 0x01; // FLG
    for (let i = 0; i < nBlocks; i++) {
      const start = i * 65535;
      const seg = data.subarray(start, Math.min(start + 65535, data.length));
      const len = seg.length;
      out[p++] = i === nBlocks - 1 ? 1 : 0; // BFINAL + BTYPE=00
      out[p++] = len & 0xff;                // LEN little-endian
      out[p++] = (len >> 8) & 0xff;
      out[p++] = (~len) & 0xff;             // NL =  ones' complement of LEN
      out[p++] = ((~len) >> 8) & 0xff;
      out.set(seg, p);
      p += len;
    }
    const ad = adler32(data);
    out[p++] = (ad >>> 24) & 0xff;
    out[p++] = (ad >>> 16) & 0xff;
    out[p++] = (ad >>> 8) & 0xff;
    out[p++] = ad & 0xff;
    return out;
  }

  /*
   * gray: Uint8Array，长度 width*height。返回 PNG 的 Uint8Array。
   * 每行前置 filter byte 0（None），像素 RGBA 四字节。
   */
  function encodeGray(gray, width, height) {
    if (gray.length !== width * height) throw new Error('灰度面阵尺寸与宽高不符');
    const rowLen = 1 + width * 4;
    const raw = new Uint8Array(rowLen * height);
    let o = 0;
    for (let y = 0; y < height; y++) {
      raw[o++] = 0; // filter: none
      for (let x = 0; x < width; x++) {
        const v = gray[y * width + x];
        raw[o++] = v; raw[o++] = v; raw[o++] = v; raw[o++] = 255;
      }
    }
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, width);
    dv.setUint32(4, height);
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 6;  // color type RGBA
    ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const idat = zlibStore(raw);
    const parts = [sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
    const total = parts.reduce((s, p) => s + p.length, 0);
    const png = new Uint8Array(total);
    let p = 0;
    for (const part of parts) { png.set(part, p); p += part.length; }
    return png;
  }

  return { encodeGray, crc32, adler32 };
});
