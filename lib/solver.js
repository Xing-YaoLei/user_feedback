/*
 * GF(2) 接片核心逻辑，浏览器与 Node 测试共用（无外部依赖）。
 *
 * 约定见随卷 说明.md：
 *  - 每个原始块 blockBytes 字节；每带三个块 甲(mask bit0=1)、乙(bit1=2)、丙(bit2=4)。
 *  - 盘上每盘记录所标各块“同位置比特的奇校验”，即按字节逐位 XOR；单块标记即该块原值。
 *  - 条带按 stripes 次序，每带 甲+乙+丙 相连，整片是连续的 8 位无符号灰度字节流。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DarkField = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 计算一组 mask（0..7）在 GF(2) 上的秩（变量为甲、乙、丙三位）。
  function maskRank(masks) {
    const basis = [0, 0, 0]; // 每列（bit0/bit1/bit2）一个主元行
    let rank = 0;
    for (const m0 of masks) {
      let v = m0 & 7;
      // 用已有主元消去低位
      for (let col = 0; col < 3; col++) {
        if ((v & (1 << col)) && basis[col]) v ^= basis[col];
      }
      if (!v) continue;
      const col = Math.log2(v & -v); // 消元后最低置位即新主元列
      basis[col] = v;
      rank++;
    }
    return rank;
  }

  /*
   * 高斯-若尔当消元（GF(2)，三个变量）。
   * plates: [{ mask: 0..7, data: Uint8Array|Buffer }]
   * 返回 Map(1|2|4 -> Uint8Array)，即 甲、乙、丙 三个原始块。
   * 秩不足时抛错。消元对全部字节同时进行，保证每个采样字节与曝光记录一致。
   */
  function solveStripe(plates, blockBytes) {
    const rows = plates.map((p) => ({
      mask: p.mask & 7,
      data: Uint8Array.from(p.data),
    }));
    const pivotRow = [];
    let rank = 0;
    const fail = (code, msg) => { const e = new Error(msg); e.code = code; throw e; };
    for (let col = 0; col < 3; col++) {
      const bit = 1 << col;
      let pi = -1;
      for (let i = rank; i < rows.length; i++) {
        if (rows[i].mask & bit) { pi = i; break; }
      }
      if (pi === -1) continue;
      const tmp = rows[rank]; rows[rank] = rows[pi]; rows[pi] = tmp;
      const pr = rows[rank];
      for (let i = 0; i < rows.length; i++) {
        if (i !== rank && (rows[i].mask & bit)) {
          rows[i].mask ^= pr.mask;
          const a = rows[i].data, b = pr.data;
          for (let k = 0; k < blockBytes; k++) a[k] ^= b[k];
          if (rows[i].mask === 0) {
            for (let k = 0; k < blockBytes; k++) {
              if (a[k] !== 0) fail('CONTRADICTION', '同位置方程互相矛盾：零系数行存在非零字节，盘片数据与 mask 标注不一致');
            }
          }
        }
      }
      pivotRow[col] = pr;
      rank++;
    }
    if (rank !== 3) {
      const err = new Error('有效片秩不足，无法唯一确定本带三个原始块（rank=' + rank + '）');
      err.code = 'RANK_DEFICIENT';
      throw err;
    }
    const out = new Map();
    for (let col = 0; col < 3; col++) {
      const r = pivotRow[col];
      if (r.mask !== (1 << col)) {
        const err = new Error('消元结果不是单位行，数据与 mask 标注不一致');
        err.code = 'RREF_FAILED';
        throw err;
      }
      out.set(1 << col, r.data);
    }
    return out;
  }

  // 单带优先读盘次序：先单块盘（mask 1/2/4），再混合校验盘，便于尽快凑满秩、少读盘。
  function readOrder(stripe) {
    const single = (p) => p.mask === 1 || p.mask === 2 || p.mask === 4;
    return [...stripe].sort((a, b) => Number(single(b)) - Number(single(a)));
  }

  /*
   * 编排整卷接片。reader 是异步函数 (plate) => Uint8Array | null：
   *  - available=false 的盘直接标记缺盘，不产生读取；
   *  - reader 返回 null 表示读出的字节指纹与本场目录不符（旧块）；
   *  - 正常返回本场字节。
   * 每带凑满秩 3 即停止；全部条带成功后拼出整幅原始面阵（甲、乙、丙顺序，条带次序）。
   * 返回 { frame: Uint8Array, report: [...], stoppedAt: null|index }。
   */
  async function reconstruct(catalog, reader) {
    const blockBytes = catalog.blockBytes;
    const frame = new Uint8Array(catalog.stripes.length * 3 * blockBytes);
    const report = [];
    let stoppedAt = null;
    for (let si = 0; si < catalog.stripes.length; si++) {
      const stripe = catalog.stripes[si];
      const equations = [];
      const usedMasks = [];
      const plates = [];
      const order = readOrder(stripe);
      const seen = new Set();
      for (const plate of order) {
        const entry = {
          path: plate.path,
          mask: plate.mask,
          available: !!plate.available,
          status: plate.available ? 'pending' : 'missing',
          used: false,
        };
        if (!plate.available) { plates.push(entry); seen.add(plate.path); continue; }
        const data = await reader(plate);
        seen.add(plate.path);
        if (data === null) {
          entry.status = 'stale'; // 读得出但属于上一场
        } else {
          entry.status = 'valid';
          entry.used = true;
          equations.push({ mask: plate.mask, data });
          usedMasks.push(plate.mask);
        }
        plates.push(entry);
        if (maskRank(usedMasks) === 3) break;
      }
      // 秩满后未读的盘也在目录里登记：缺盘按目录标 missing，可读但未读标 unread，均不计读取量。
      for (const plate of order) {
        if (!seen.has(plate.path)) {
          plates.push({
            path: plate.path, mask: plate.mask,
            available: !!plate.available,
            status: plate.available ? 'unread' : 'missing',
            used: false,
          });
        }
      }
      const rank = maskRank(usedMasks);
      if (rank !== 3) {
        stoppedAt = si;
        report.push({ index: si, rank, complete: false, plates, blocks: null });
        break;
      }
      const blocks = solveStripe(equations, blockBytes);
      const base = si * 3 * blockBytes;
      frame.set(blocks.get(1), base);
      frame.set(blocks.get(2), base + blockBytes);
      frame.set(blocks.get(4), base + 2 * blockBytes);
      report.push({ index: si, rank, complete: true, plates, blocks: [1, 2, 4] });
    }
    return {
      frame: stoppedAt === null ? frame : frame.slice(0, (stoppedAt) * 3 * blockBytes),
      report,
      stoppedAt,
    };
  }

  // 面阵几何：连续字节按 width 逐行排为 8 位灰度图。
  function frameGeometry(catalog) {
    const bytes = catalog.stripes.length * 3 * catalog.blockBytes;
    return { width: catalog.width, height: bytes / catalog.width, bytes };
  }

  return { maskRank, solveStripe, readOrder, reconstruct, frameGeometry };
});
