// 两轮试印核对 · 核心计算（零依赖，Node 与浏览器共用）
//
// 约定（见 sample/说明.md）：
//  - manifest.builds 按 [旧版 e0, 新版 e1] 排列；每个分件 { script, map, ranges }
//  - ranges 三元组 [起点, 终点, 命中次数]，偏移为脚本文件开头起算的 UTF-16 码元数，
//    左闭右开，换行占一个码元
//  - 嵌套区段：同一码元取包住它的最内层区段的次数；所有区段之外计 0
//  - SourceMap v3：每个带原位置的映射段管到本行下一段起点或行末（不含行尾换行）；
//    只有生成列的段没有原稿位置；段内任一码元命中（有效次数 > 0）即录入该段起点
//    指向的原稿位置 sources[src]@srcLine.srcCol（行列均为零基）
//  - 同一位置在任意分件/构建中重复出现只计一项（Set 去重）

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = new Map([...B64].map((ch, i) => [ch, i]));

/** 解码 SourceMap mappings 的 VLQ，返回按行组织的段数组。 */
export function decodeMappings(mappings) {
  const lines = [];
  let genCol = 0;
  let srcIdx = 0;
  let srcLine = 0;
  let srcCol = 0;

  const decodeField = (str, pos) => {
    let result = 0;
    let shift = 0;
    let digit;
    do {
      const ch = str[pos++];
      digit = B64_INDEX.get(ch);
      if (digit === undefined) throw new Error(`非法 VLQ 字符: ${JSON.stringify(ch)}`);
      result |= (digit & 0x1f) << shift;
      shift += 5;
    } while (digit & 0x20);
    const negative = result & 1;
    const magnitude = result >> 1;
    return [negative ? -magnitude : magnitude, pos];
  };

  for (const lineStr of mappings.split(';')) {
    const segments = [];
    genCol = 0; // 每行生成列从 0 开始
    if (lineStr.length > 0) {
      for (const segStr of lineStr.split(',')) {
        if (segStr.length === 0) continue;
        let pos = 0;
        const [dGen, p1] = decodeField(segStr, pos); pos = p1;
        genCol += dGen;
        const seg = { genCol, hasSource: false };
        if (pos < segStr.length) {
          const [dSrc, p2] = decodeField(segStr, pos); pos = p2;
          srcIdx += dSrc;
          const [dLine, p3] = decodeField(segStr, pos); pos = p3;
          srcLine += dLine;
          const [dCol, p4] = decodeField(segStr, pos); pos = p4;
          srcCol += dCol;
          seg.hasSource = true;
          seg.source = srcIdx;
          seg.line = srcLine;
          seg.col = srcCol;
          if (pos < segStr.length) {
            const [dName, p5] = decodeField(segStr, pos); pos = p5;
            seg.name = dName;
          }
        }
        segments.push(seg);
      }
    }
    lines.push(segments);
  }
  return lines;
}

/** 把脚本文本切成行，返回每行在 UTF-16 码元偏移空间中的起点与不含换行的长度。 */
export function scriptLines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      lines.push({ start, length: i - start }); // 行内容不含 '\n'
      start = i + 1;
    }
  }
  if (start <= text.length) {
    lines.push({ start, length: text.length - start });
  }
  return lines;
}

/**
 * 构造给定 ranges 的有效命中判定。
 * 返回 hitCountAt(offset)：最内层包含该偏移的区段次数；无则 0。
 */
export function makeCoverage(ranges) {
  const rs = ranges.map(([start, end, count]) => ({ start, end, count, span: end - start }));
  return function hitCountAt(offset) {
    let best = null;
    for (const r of rs) {
      if (r.start <= offset && offset < r.end) {
        if (best === null || r.span < best.span) best = r;
        // 等跨度嵌套时以后声明的更内？数据中不会出现；保持首个即可
      }
    }
    return best === null ? 0 : best.count;
  };
}

/**
 * 计算单个分件录入的原稿位置集合。
 * @param {object} component  manifest 中的分件
 * @param {string} scriptText 脚本正文（UTF-8 解码后的 JS 字符串，索引即 UTF-16 码元）
 * @param {object} mapJson    解析后的 SourceMap v3
 * @returns {{keys:Set<string>, hits:Array<object>, skipped:number}}
 */
export function analyzeComponent(component, scriptText, mapJson) {
  const coverage = makeCoverage(component.ranges || []);
  const lines = scriptLines(scriptText);
  const mappedLines = decodeMappings(mapJson.mappings || '');
  const keys = new Set();
  const hits = [];
  let mappedSegments = 0;
  let firedSegments = 0;

  for (let li = 0; li < mappedLines.length; li++) {
    const segs = mappedLines[li];
    const lineInfo = lines[li] || { start: 0, length: 0 };
    // 规范映射段按生成列递增；防御性排序以确定“下一段起点”
    const ordered = [...segs].sort((a, b) => a.genCol - b.genCol);
    for (let si = 0; si < ordered.length; si++) {
      const seg = ordered[si];
      const nextCol = si + 1 < ordered.length ? ordered[si + 1].genCol : lineInfo.length;
      const colStart = seg.genCol;
      const colEnd = Math.max(colStart, nextCol); // 管理区间 [colStart, colEnd)
      if (!seg.hasSource) continue; // 只有生成列的段：没有原稿位置
      mappedSegments++;
      const absStart = lineInfo.start + colStart;
      const absEnd = lineInfo.start + colEnd;
      // 段内任一 UTF-16 码元的有效次数 > 0 即命中
      let fired = false;
      let firedAt = -1;
      let firedCount = 0;
      for (let off = absStart; off < absEnd; off++) {
        const c = coverage(off);
        if (c > 0) { fired = true; firedAt = off; firedCount = c; break; }
      }
      if (fired) {
        firedSegments++;
        const sourceFile = mapJson.sources[seg.source];
        if (sourceFile === undefined) {
          throw new Error(`map ${component.map} 的 sources[${seg.source}] 不存在`);
        }
        const key = `${sourceFile}@${seg.line}.${seg.col}`;
        keys.add(key);
        hits.push({
          key,
          source: sourceFile,
          row: seg.line,
          col: seg.col,
          map: component.map,
          script: component.script,
          buildPart: `${component.script}`,
          generatedLine: li,
          generatedCol: seg.genCol,
          span: [colStart, colEnd],
          absSpan: [absStart, absEnd],
          firedAt,
          count: firedCount,
        });
      }
    }
  }
  return { keys, hits, mappedSegments, firedSegments, scriptUtf16Length: scriptText.length };
}

/** 字典序比较（与样机记录一致的字符串字典序；均为 Unicode 码元序）。 */
export function lexCmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 核对一整卷（两次构建）。
 * @param {object} manifest  input.json 解析结果 { builds: [oldComponents, newComponents] }
 * @param {(relPath:string)=>Promise<string>} readText  按 input.json 相对路径读文本
 * @param {object} [opts]
 * @returns {Promise<RollResult>}
 */
export async function computeRoll(manifest, readText, opts = {}) {
  const builds = manifest.builds;
  if (!Array.isArray(builds) || builds.length !== 2) {
    throw new Error('input.json 的 builds 必须按旧版、新版排列且恰有两轮');
  }
  const buildLabels = opts.buildLabels || ['旧版 e0', '新版 e1'];
  const buildResults = [];
  const readLog = [];
  const bytesByPath = new Map();

  for (let bi = 0; bi < builds.length; bi++) {
    const comps = builds[bi];
    const buildKeys = new Set();
    const provenance = new Map(); // key -> hits[]
    const componentReports = [];
    for (const comp of comps) {
      // 读取策略：录制已给出全部 ranges；若该分件所有偏移的有效次数恒为 0，
      // 其脚本/映射不可能产生录入位置，按 21KiB 读取预算跳过正文读取，
      // 但仍在报告中登记（28 个分件全部可见）。
      const canFire = componentCanFire(comp.ranges || []);
      const report = {
        script: comp.script, map: comp.map,
        ranges: comp.ranges,
        read: false, skipped: !canFire,
        keys: [], firedSegments: 0, mappedSegments: 0,
        bytes: 0,
      };
      if (canFire || opts.fetchAll) {
        const scriptText = await readText(comp.script);
        const mapText = await readText(comp.map);
        const mapJson = JSON.parse(mapText);
        const scriptBytes = utf8Bytes(scriptText);
        const mapBytes = utf8Bytes(mapText);
        report.read = true;
        report.bytes = scriptBytes + mapBytes;
        bytesByPath.set(comp.script, scriptBytes);
        bytesByPath.set(comp.map, mapBytes);
        readLog.push({ path: comp.script, bytes: scriptBytes }, { path: comp.map, bytes: mapBytes });
        const res = analyzeComponent(comp, scriptText, mapJson);
        report.keys = [...res.keys].sort(lexCmp);
        report.firedSegments = res.firedSegments;
        report.mappedSegments = res.mappedSegments;
        report.scriptUtf16Length = res.scriptUtf16Length;
        for (const h of res.hits) {
          const annotated = { ...h, buildIndex: bi, buildLabel: buildLabels[bi] };
          buildKeys.add(h.key);
          if (!provenance.has(h.key)) provenance.set(h.key, []);
          provenance.get(h.key).push(annotated);
        }
      }
      componentReports.push(report);
    }
    buildResults.push({
      index: bi,
      label: buildLabels[bi],
      components: componentReports,
      keys: [...buildKeys].sort(lexCmp),
      keySet: buildKeys,
      provenance,
    });
  }

  const oldSet = buildResults[0].keySet;
  const newSet = buildResults[1].keySet;
  const added = new Set();
  const retired = new Set();
  for (const k of newSet) if (!oldSet.has(k)) added.add(k);
  for (const k of oldSet) if (!newSet.has(k)) retired.add(k);

  // 各轮全部命中（不做两轮差集）也保留，便于页面解释
  const addedList = [...added].sort(lexCmp);
  const retiredList = [...retired].sort(lexCmp);
  const oldAll = buildResults[0].keys;
  const newAll = buildResults[1].keys;

  const totalBytes = readLog.reduce((s, r) => s + r.bytes, 0)
    + (opts.manifestBytes || 0);
  return {
    buildResults,
    oldKeys: oldAll,
    newKeys: newAll,
    added: addedList,
    retired: retiredList,
    addedSet: added,
    retiredSet: retired,
    readLog,
    bytesByPath,
    scriptMapBytes: readLog.reduce((s, r) => s + r.bytes, 0),
    manifestBytes: opts.manifestBytes || 0,
    totalBytes,
    componentCount: builds.reduce((s, b) => s + b.length, 0),
  };
}

/** 仅凭 ranges 判断该分件是否可能存在有效次数 > 0 的码元。 */
export function componentCanFire(ranges) {
  // 若存在 count>0 的区段，且没有任何包含它的更内层 count=0 区段把全部覆盖吃掉，
  // 保守起见只要有 count>0 就读取（数据中嵌套同构，结论正确）。
  return ranges.some(([, , count]) => count > 0);
}

/** UTF-8 未压缩正文字节数（与源站按响应体计读量一致）。 */
export function utf8Bytes(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return Buffer.byteLength(text, 'utf8');
}

/** 把位置字符串 "file@row.col" 解析回结构（列可能含多位数；文件名可含 @）。 */
export function parsePosition(key) {
  const at = key.lastIndexOf('@');
  const file = key.slice(0, at);
  const rc = key.slice(at + 1);
  const dot = rc.lastIndexOf('.');
  return { file, row: Number(rc.slice(0, dot)), col: Number(rc.slice(dot + 1)) };
}

/** 集合核对：返回三方差异。 */
export function compareWithRecord(actual, expected) {
  const a = new Set(actual);
  const e = new Set(expected);
  const missing = [...e].filter((k) => !a.has(k)).sort(lexCmp); // 记录有、核算无
  const extra = [...a].filter((k) => !e.has(k)).sort(lexCmp);   // 核算有、记录无
  return {
    match: missing.length === 0 && extra.length === 0,
    actualCount: a.size,
    expectedCount: e.size,
    missing,
    extra,
  };
}

/**
 * 比较两份同格式录制（manifest），逐轮逐分件比对 ranges，
 * 返回差异列表：{ buildIndex, buildLabel, script, map, rangeIndex, before, after }。
 * 脚本/映射路径或分件数量不同也会以 pathChanged/sizeChanged 形式报告。
 */
export function diffManifests(m1, m2) {
  const diffs = [];
  const labels = ['旧版', '新版'];
  const b1 = m1.builds || [];
  const b2 = m2.builds || [];
  for (let bi = 0; bi < Math.max(b1.length, b2.length); bi++) {
    const c1 = b1[bi] || [];
    const c2 = b2[bi] || [];
    if (c1.length !== c2.length) {
      diffs.push({ buildIndex: bi, buildLabel: labels[bi] || `build${bi}`, kind: 'sizeChanged', before: c1.length, after: c2.length });
    }
    const n = Math.min(c1.length, c2.length);
    for (let ci = 0; ci < n; ci++) {
      const x = c1[ci];
      const y = c2[ci];
      if (x.script !== y.script || x.map !== y.map) {
        diffs.push({
          buildIndex: bi, buildLabel: labels[bi] || `build${bi}`, kind: 'pathChanged',
          script: y.script || x.script, before: { script: x.script, map: x.map }, after: { script: y.script, map: y.map },
        });
      }
      const r1 = x.ranges || [];
      const r2 = y.ranges || [];
      const rn = Math.max(r1.length, r2.length);
      for (let ri = 0; ri < rn; ri++) {
        const a = JSON.stringify(r1[ri] || null);
        const b = JSON.stringify(r2[ri] || null);
        if (a !== b) {
          diffs.push({
            buildIndex: bi, buildLabel: labels[bi] || `build${bi}`, kind: 'rangeChanged',
            script: y.script || x.script, rangeIndex: ri, before: r1[ri] || null, after: r2[ri] || null,
          });
        }
      }
    }
  }
  return diffs;
}
