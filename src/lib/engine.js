'use strict';
/*
 * 套色底片看样台 —— 纯像素合成引擎（无 DOM 依赖，浏览器与 Node 共用）。
 *
 * 约定（与 sample/说明.md 一致）：
 *  - 底片为 size×size 单字节灰度，逐行存放；0 透底，非 0 完全遮盖下层。
 *  - 底板为不透明黑色。
 *  - mirror：沿竖直中线翻面；turn：翻面后顺时针旋转的直角数（0..3）。
 *  - edges：最终朝向下的 [左,上,右,下] 片内遮边，左上含边、右下不含。
 *  - order 越大越靠近观者。pos 为成片坐标中的左上角。
 *  - view 给出 edition（0/1，选 first/second 资源）与 crop [左,上,宽,高]。
 *
 * 输出为一格一像素的灰度缓冲，RGB 三通道相等且完全不透明。
 */

/**
 * 把一张底片按 mirror/turn 变换成最终朝向的 size×size 灰度图。
 * 返回 Uint8Array，索引 [y*size + x]。
 *
 * 取景单约定：mirror 为沿竖直中线翻面，turn 为翻面后顺时针转过的直角数。
 * 该约定经与样机四张成片逐像素核对，目标像素 (x,y) 的取源坐标等价于：
 *   先把目标点逆时针回退 turn 个直角，再按竖直中线翻面取源。
 * 逆时针 90°：(u,v) -> (v, n-1-u)；竖直翻面：u -> n-1-u。
 */
function orientTile(src, size, mirror, turn) {
  const out = new Uint8Array(size * size);
  const n = size;
  // 逆时针旋转 turn 次的目标->源坐标表
  const invRot = [
    (x, y) => [x, y],
    (x, y) => [y, n - 1 - x],
    (x, y) => [n - 1 - x, n - 1 - y],
    (x, y) => [n - 1 - y, x],
  ];
  const map = invRot[turn & 3];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const [u, v] = map(x, y);
      const sx = mirror ? n - 1 - u : u;
      const sy = v;
      out[y * n + x] = src[sy * n + sx];
    }
  }
  return out;
}

/** 判断最终朝向下的片内坐标 (lx, ly) 是否落在遮边之外（被遮去）。 */
function isMasked(lx, ly, size, edges) {
  const [left, top, right, bottom] = edges;
  // 左上含边、右下不含：保留区间 [left, right) × [top, bottom)
  return lx < left || lx >= right || ly < top || ly >= bottom;
}

/**
 * 计算一卷作业在整卷画布上的覆盖范围（含所有底片位置与遮边后的有效区域）。
 * 返回 {width, height}，画布原点取所有 pos 的最小值并平移到 0。
 */
function canvasBounds(manifest) {
  const size = manifest.size;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const tile of manifest.tiles) {
    const [px, py] = tile.pos;
    const [l, t, r, b] = tile.edges;
    // 遮边只可能缩小有效区域；整卷范围按底片完整外接框计算即可，
    // 多出的部分由黑底填充，不影响裁剪结果。
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px + size);
    maxY = Math.max(maxY, py + size);
  }
  if (!isFinite(minX)) return { minX: 0, minY: 0, width: 0, height: 0 };
  return { minX, minY, width: maxX - minX, height: maxY - minY };
}

/**
 * 合成整卷画布（一次合成，四格共用）。
 * tiles: 已取回的底片字节 Map，键为资源相对地址，值为 Uint8Array(长度 size²)。
 * edition: 0 取 first，1 取 second。
 * 返回 { minX, minY, width, height, gray: Uint8Array }，gray 为不透明灰度。
 */
function composeRoll(manifest, tiles, edition) {
  const size = manifest.size;
  const bounds = canvasBounds(manifest);
  const { minX, minY, width, height } = bounds;
  // 不透明黑底
  const canvas = new Uint8Array(width * height);

  // order 从小到大：先画远离观者的，后画靠近观者的遮盖之
  const ordered = manifest.tiles
    .map((tile, index) => ({ tile, index }))
    .sort((a, b) => {
      const d = a.tile.order - b.tile.order;
      return d !== 0 ? d : a.index - b.index;
    });

  for (const { tile } of ordered) {
    const resource = edition === 1 ? tile.second : tile.first;
    const bytes = tiles.get(resource);
    if (!bytes) {
      // 未取回的底片不参与本格合成，其区域由不透明黑底（或已画下层）承接
      continue;
    }
    if (bytes.length !== size * size) {
      throw new Error('底片尺寸不符：' + resource + ' 长度 ' + bytes.length);
    }
    const oriented = orientTile(bytes, size, !!tile.mirror, tile.turn | 0);
    const [px, py] = tile.pos;
    const [left, top, right, bottom] = tile.edges;
    for (let ly = 0; ly < size; ly++) {
      const cy = py + ly - minY;
      if (cy < 0 || cy >= height) continue;
      for (let lx = 0; lx < size; lx++) {
        if (isMasked(lx, ly, size, [left, top, right, bottom])) continue;
        const v = oriented[ly * size + lx];
        if (v === 0) continue; // 透底
        const cx = px + lx - minX;
        if (cx < 0 || cx >= width) continue;
        canvas[cy * width + cx] = v; // 非零完全遮盖
      }
    }
  }
  return { minX, minY, width, height, gray: canvas };
}

/**
 * 从整卷画布按取景单裁剪一格。
 * crop: [左,上,宽,高]，成片坐标系（未平移）。
 * 返回 Uint8Array，长度 w*h 的灰度。
 */
function cropView(roll, crop) {
  const [cx, cy, w, h] = crop;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = cy + y - roll.minY;
    for (let x = 0; x < w; x++) {
      const sx = cx + x - roll.minX;
      let v = 0;
      if (sx >= 0 && sy >= 0 && sx < roll.width && sy < roll.height) {
        v = roll.gray[sy * roll.width + sx];
      }
      out[y * w + x] = v; // 越界格按黑底处理
    }
  }
  return out;
}

/** 灰度转 RGBA（RGB 相等、完全不透明）。 */
function grayToRGBA(gray) {
  const rgba = new Uint8ClampedArray(gray.length * 4);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    rgba[j] = gray[i];
    rgba[j + 1] = gray[i];
    rgba[j + 2] = gray[i];
    rgba[j + 3] = 255;
  }
  return rgba;
}

/**
 * 计算一卷四格需要读取的去重资源集合。
 * 同一资源地址只计一次；两版被实际用到的都计入（含换过的底片）。
 * 返回 { resources: string[], perView: string[][] }
 */
function planResources(manifest) {
  const perView = manifest.views.map((view) => {
    const edition = view.edition | 0;
    const set = new Set();
    for (const tile of manifest.tiles) {
      set.add(edition === 1 ? tile.second : tile.first);
    }
    return [...set].sort();
  });
  const all = new Set();
  for (const list of perView) for (const r of list) all.add(r);
  return { resources: [...all].sort(), perView };
}

/**
 * 判断底片的完整 n×n 外接框（pos 为左上角）是否与某格裁剪框相交。
 * 遮边只在合成阶段裁掉片内像素，不改变底片的成片外接位置；
 * 因此读取计划必须按完整外接框求交，避免漏掉遮边外仍落在裁剪框内的情况。
 */
function tileIntersectsCrop(tile, crop) {
  const [px, py] = tile.pos;
  const n = tile._size;
  const ex0 = px;
  const ey0 = py;
  const ex1 = px + n;
  const ey1 = py + n;
  const [cx, cy, cw, ch] = crop;
  return !(ex1 <= cx || ex0 >= cx + cw || ey1 <= cy || ey0 >= cy + ch);
}

/**
 * 冷开读取计划：四格依次走完，每格只读取与该格裁剪框相交的底片，
 * 已读资源跨格复用、不重复计数。同一资源地址代表同一份字节。
 * 返回 {
 *   resources: string[]，        // 全卷去重后需读取的资源（稳定排序）
 *   perView: string[][]，        // 每格实际需要的资源（含历史已读）
 *   newPerView: string[][]，     // 每格首次出现、需要新发请求的资源
 * }
 */
function planColdReads(manifest) {
  const seen = new Set();
  const perView = [];
  const newPerView = [];
  for (const view of manifest.views) {
    const edition = view.edition | 0;
    const need = new Set();
    const fresh = [];
    for (const tile of manifest.tiles) {
      const probe = { pos: tile.pos, _size: manifest.size };
      if (!tileIntersectsCrop(probe, view.crop)) continue;
      const resource = edition === 1 ? tile.second : tile.first;
      need.add(resource);
      if (!seen.has(resource)) {
        seen.add(resource);
        fresh.push(resource);
      }
    }
    perView.push([...need].sort());
    newPerView.push(fresh.sort());
  }
  return { resources: [...seen].sort(), perView, newPerView };
}

/** 对一段灰度数据计算 SHA-256（十六进制），与样机 receipt 口径一致。 */
async function sha256Gray(gray, subtle) {
  const digest = await subtle.digest('SHA-256', gray);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const engine = {
  orientTile,
  isMasked,
  canvasBounds,
  composeRoll,
  cropView,
  grayToRGBA,
  planResources,
  planColdReads,
  tileIntersectsCrop,
  sha256Gray,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = engine;
}
if (typeof globalThis !== 'undefined') {
  globalThis.LightTableEngine = engine;
}
