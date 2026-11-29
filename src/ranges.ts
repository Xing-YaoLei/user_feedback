/**
 * 字节区间工具。
 * 一个表示（representation）的已缓存内容用一组互不重叠、已排序、
 * 相邻即合并的片段（fragment）描述，容量按片段字节数之和核算。
 *
 * 片段可携带依赖标签（源站响应声明的标签）。同一片段内各字节的标签可以
 * 不同：当一次新回源只覆盖旧片段的一部分时，只有被新响应覆盖的字节换成
 * 该响应的标签，其余字节保留各自旧标签。这样合并同一表示的多个 206 分片
 * 时不会丢失任何一片的标签，按标签清除时也不会漏掉只被部分覆盖的表示。
 */

import type { ByteRange } from './headers.ts';

export interface Fragment {
  start: number;
  end: number; // 含端点
  body: Buffer;
  /** 与片段字节同构的标签段落，升序、互不重叠、覆盖整个片段；缺失表示无标签。 */
  tagged?: TagSegment[];
}

/** 一段连续字节对应的依赖标签。 */
export interface TagSegment {
  start: number;
  end: number; // 含端点
  tags: string[];
}

export function sameTags(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((tag, i) => tag === b[i]);
}

/** 片段覆盖的字节数（区间重叠时通过合并保证不会重复计数）。 */
export function fragmentBytes(fragments: Fragment[]): number {
  let sum = 0;
  for (const f of fragments) sum += f.end - f.start + 1;
  return sum;
}

/** 片段内出现过的标签并集（按段落顺序去重）。 */
export function fragmentTags(fragment: Fragment): string[] {
  const out: string[] = [];
  if (!fragment.tagged) return out;
  for (const seg of fragment.tagged) {
    for (const tag of seg.tags) if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

/** 表示所有片段标签的并集。 */
export function collectTags(fragments: Fragment[]): string[] {
  const out: string[] = [];
  for (const f of fragments) {
    for (const tag of fragmentTags(f)) if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

/** 把表示的全部字节重新标记为 tags（用于带标签的 304 刷新）。 */
export function retagAll(fragments: Fragment[], tags: string[]): void {
  for (const f of fragments) {
    f.tagged = [{ start: f.start, end: f.end, tags: [...tags] }];
  }
}

/**
 * 按「后出现的段落优先」归一化标签覆盖：
 * 输出恰好覆盖 [start,end] 的连续段落，相邻同标签段落合并。
 */
export function normalizeSegments(
  segments: TagSegment[],
  start: number,
  end: number,
): TagSegment[] {
  if (start > end) return [];
  const parts: Array<{ start: number; end: number; tags: string[] }> = [];
  for (const seg of segments) {
    const s = Math.max(seg.start, start);
    const e = Math.min(seg.end, end);
    if (s <= e) parts.push({ start: s, end: e, tags: [...seg.tags] });
  }

  const bounds = new Set<number>([start, end + 1]);
  for (const part of parts) {
    bounds.add(part.start);
    bounds.add(part.end + 1);
  }
  const points = [...bounds].filter((p) => p >= start && p <= end + 1).sort((a, b) => a - b);

  const out: TagSegment[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const s = points[i];
    const e = points[i + 1] - 1;
    if (s > e) continue;
    let tags: string[] = [];
    for (const part of parts) {
      if (part.start <= s && part.end >= e) tags = part.tags; // 后出现者覆盖
    }
    const last = out[out.length - 1];
    if (last && last.end + 1 === s && sameTags(last.tags, tags)) {
      last.end = e;
    } else {
      out.push({ start: s, end: e, tags: [...tags] });
    }
  }
  return out;
}

/**
 * 插入一个新片段并就地合并重叠/相邻片段。
 * 调用方必须保证同一表示内的片段内容一致（同 ETag、同总长度）。
 * 正文按字节合并（新片段覆盖重叠区）；标签同理，但保留旧片段在未覆盖区的标签。
 */
export function insertFragment(fragments: Fragment[], incoming: Fragment): Fragment[] {
  let mergedStart = incoming.start;
  let mergedEnd = incoming.end;
  let mergedBody = incoming.body;
  const absorbed: Fragment[] = [];

  const kept: Fragment[] = [];
  for (const f of fragments) {
    // 相邻或重叠即合并（含端点：f.end + 1 >= mergedStart）
    if (f.end + 1 < mergedStart || f.start > mergedEnd + 1) {
      kept.push(f);
      continue;
    }
    const newStart = Math.min(mergedStart, f.start);
    const newEnd = Math.max(mergedEnd, f.end);
    const combined = Buffer.allocUnsafe(newEnd - newStart + 1);
    // 先写旧片段，再写新片段；重叠区由后写入的同内容字节覆盖（同表示内容一致）
    f.body.copy(combined, f.start - newStart);
    mergedBody.copy(combined, mergedStart - newStart);
    absorbed.push(f);
    mergedStart = newStart;
    mergedEnd = newEnd;
    mergedBody = combined;
  }

  const segments: TagSegment[] = [];
  for (const f of absorbed) if (f.tagged) segments.push(...f.tagged);
  if (incoming.tagged) segments.push(...incoming.tagged);

  kept.push({
    start: mergedStart,
    end: mergedEnd,
    body: mergedBody,
    tagged: normalizeSegments(segments, mergedStart, mergedEnd),
  });
  kept.sort((a, b) => a.start - b.start);
  fragments.length = 0;
  fragments.push(...kept);
  return fragments;
}

/** 判断 [start,end] 是否已被片段完全覆盖。 */
export function isCovered(fragments: Fragment[], start: number, end: number): boolean {
  let cursor = start;
  for (const f of fragments) {
    if (f.start > cursor) return false;
    cursor = Math.max(cursor, f.end + 1);
    if (cursor > end) return true;
  }
  return cursor > end;
}

/** 计算覆盖 [start,end] 还缺失的区间列表（已排序、相邻合并）。 */
export function findGaps(fragments: Fragment[], start: number, end: number): ByteRange[] {
  const gaps: ByteRange[] = [];
  let cursor = start;
  for (const f of fragments) {
    if (f.start > cursor) {
      gaps.push({ start: cursor, end: Math.min(f.start - 1, end) });
    }
    cursor = Math.max(cursor, f.end + 1);
    if (cursor > end) return gaps;
  }
  if (cursor <= end) gaps.push({ start: cursor, end });
  return gaps;
}

/** 将多个相邻区间合并为一个并集区间；空列表返回 null。 */
export function unionRanges(ranges: ByteRange[]): ByteRange | null {
  if (ranges.length === 0) return null;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let { start, end } = sorted[0];
  for (const r of sorted.slice(1)) {
    if (r.start <= end + 1) {
      end = Math.max(end, r.end);
    } else {
      // 调用场景下缺口彼此相邻（同一连续请求区间的缺口），这里保守处理
      start = Math.min(start, r.start);
      end = Math.max(end, r.end);
    }
  }
  return { start, end };
}

/** 从片段中读取 [start,end] 的字节，未完全覆盖时返回 null。 */
export function readBytes(fragments: Fragment[], start: number, end: number): Buffer | null {
  if (!isCovered(fragments, start, end)) return null;
  const out = Buffer.allocUnsafe(end - start + 1);
  for (const f of fragments) {
    const s = Math.max(f.start, start);
    const e = Math.min(f.end, end);
    if (s > e) continue;
    f.body.copy(out, s - start, s - f.start, e - f.start + 1);
  }
  return out;
}

/** 判断片段集合是否已覆盖完整表示。 */
export function isComplete(fragments: Fragment[], totalLength: number): boolean {
  return totalLength !== Number.POSITIVE_INFINITY && isCovered(fragments, 0, totalLength - 1);
}
