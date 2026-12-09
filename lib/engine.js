"use strict";

/*
 * 校读引擎（浏览器与 Node 共用，无任何外部依赖）。
 *
 * 规则（见 sample/说明.md）：
 *  - 原字 = Unicode 扩展字素簇（Intl.Segmenter grapheme）。
 *  - 折合：德文 ß -> ss，NFKD，去除 Unicode 类别 M 的附标，转小写。
 *  - 检字串用同一折合规则。
 *  - 登记全部连续匹配，可重叠；命中只覆盖某个原字的一部分（如连字 ﬁ 中的 f）
 *    时，定位扩展到包含它的完整原字。
 *  - 同一次检字在同一行落到完全相同的原文区间只记一次。
 *  - 位置按整行起点的 UTF-16 码元（含起点、不含终点）。
 *  - 行内按原文位置先后排列；不跨行匹配。
 *
 * 关键正确性点：文字分片只用于着色，匹配在“各片无分隔连读”的整行文本上做，
 * 因此跨标色片、组合附标、连字、星平面 emoji（ZWJ 序列）都不影响定位。
 */

const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

// 折合。先把 ß 展开成 ss，再 NFKD，剥离所有 M 类附标，最后小写。
function fold(s) {
  return s
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
}

// 扩展字素簇切分，记录每个原字在整行中的 UTF-16 起止。
function graphemes(text) {
  const out = [];
  for (const part of GRAPHEME_SEGMENTER.segment(text)) {
    out.push({ start: part.index, end: part.index + part.segment.length, text: part.segment });
  }
  return out;
}

/*
 * 分析一行：
 *  pieces     原排版切开的文字片（保持分片，仅用于着色）
 * 返回整行文本、原字表、折合串，以及按 UTF-16 码元对齐的原字归属表。
 */
function analyzeLine(pieces) {
  const text = pieces.join("");
  const graphs = graphemes(text);
  let folded = "";
  const owner = []; // owner[k]：折合串第 k 个 UTF-16 码元属于第几个原字
  graphs.forEach((g, gi) => {
    const f = fold(g.text);
    for (let k = 0; k < f.length; k += 1) owner.push(gi);
    folded += f;
  });
  // 健全性：逐原字折合拼接必须等于整行一次折合（NFKD/剥离附标不应产生跨界差异）。
  if (folded !== fold(text)) {
    throw new Error("fold decomposition mismatch on line: " + text);
  }
  return { text, graphs, folded, owner };
}

/*
 * 在一行的折合串上找全部连续匹配（可重叠），映射回完整原字区间。
 * 返回 [{start,end,text}]，按位置升序；同一原文区间去重。
 */
function searchLine(analysis, foldedQuery) {
  const hits = [];
  if (!foldedQuery) return hits;
  const seen = new Set();
  let from = 0;
  while (true) {
    const idx = analysis.folded.indexOf(foldedQuery, from);
    if (idx < 0) break;
    const firstGraph = analysis.owner[idx];
    const lastGraph = analysis.owner[idx + foldedQuery.length - 1];
    const start = analysis.graphs[firstGraph].start;
    const end = analysis.graphs[lastGraph].end;
    const key = start + ":" + end;
    if (!seen.has(key)) {
      seen.add(key);
      hits.push({ start, end, text: analysis.text.slice(start, end) });
    }
    from = idx + 1; // 允许重叠匹配
  }
  return hits;
}

/*
 * alphabet 是卷方给出的、该 shard 折合后可能出现的全部字符集合。
 * 若检字串折合后含 alphabet 之外的字符，该 shard 绝无命中，可整卷跳过不读取。
 * 这是把读取量压到 13KiB 内的关键，且不改变任何结果。
 */
function shardCouldContain(alphabet, foldedQuery) {
  for (let i = 0; i < foldedQuery.length; i += 1) {
    if (alphabet.indexOf(foldedQuery[i]) < 0) return false;
  }
  return true;
}

/*
 * 扫描整卷。
 *  input: { shards:[{path,alphabet}], queries:[...] }
 *  readShard(path): Promise<原始行数组>，仅在需要时才被调用（便于计量读取量）
 * 返回 { results: 每个检字串一组 [行号,起,止,选区文字]，eligibleShards, skippedShards }
 */
async function scanRoll(input, readShard) {
  const foldedQueries = input.queries.map(fold);
  const results = input.queries.map(() => []);
  const eligibleShards = [];
  const skippedShards = [];

  await input.shards.reduce(async (prev, shard) => {
    await prev;
    // 只要有一个检字串可能落在该 shard，就需要读取；否则整 shard 跳过。
    const useful = foldedQueries.some((fq) => shardCouldContain(shard.alphabet, fq));
    if (!useful) {
      skippedShards.push(shard.path);
      return;
    }
    eligibleShards.push(shard.path);
    const rows = await readShard(shard.path);
    for (const [lineId, pieces] of rows) {
      const analysis = analyzeLine(pieces);
      input.queries.forEach((q, qi) => {
        const hits = searchLine(analysis, foldedQueries[qi]);
        for (const h of hits) {
          results[qi].push([lineId, h.start, h.end, h.text]);
        }
      });
    }
  }, Promise.resolve());

  return { results, eligibleShards, skippedShards };
}

const api = { fold, graphemes, analyzeLine, searchLine, shardCouldContain, scanRoll };
if (typeof module !== "undefined" && module.exports) {
  module.exports = api;
}
if (typeof window !== "undefined") {
  window.ProofEngine = api;
}
