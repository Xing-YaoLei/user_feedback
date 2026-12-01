/**
 * 无依赖的通用工具：稳定序列化/哈希、路径、叶子遍历、版本比较、进程与 sleep。
 */
import { createHash } from 'node:crypto';

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 稳定 JSON 序列化：对象键按字典序排序，保证同一内容得到同一哈希。
 * 仅支持 JSON 可表示的数据（配置内容的约定）。
 */
export function stableStringify(value) {
  return JSON.stringify(value, (_key, v) => {
    if (isPlainObject(v)) {
      return Object.keys(v)
        .sort()
        .reduce((acc, k) => {
          acc[k] = v[k];
          return acc;
        }, {});
    }
    return v;
  });
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 计算片段内容的内容指纹 */
export function hashContent(content) {
  return sha256Text(stableStringify(content));
}

export function deepClone(value) {
  return structuredClone(value);
}

/** 把点分路径字符串或段数组归一为段数组（键名约定为不含 '.' 的简单标识符） */
export function parseSegments(path) {
  if (Array.isArray(path)) return path.map((s) => String(s));
  if (typeof path === 'string') return path.split('.').filter((s) => s.length > 0);
  throw new TypeError(`路径必须是字符串或数组，收到 ${typeof path}`);
}

/**
 * 遍历配置树的所有叶子。数组整体视为一个叶子值（不深入数组元素）。
 * @returns {Array<{segments: string[], value: unknown}>}
 */
export function collectLeaves(obj, prefix = [], out = []) {
  if (Array.isArray(obj) || !isPlainObject(obj)) {
    out.push({ segments: prefix.slice(), value: obj });
    return out;
  }
  for (const key of Object.keys(obj)) {
    collectLeaves(obj[key], [...prefix, key], out);
  }
  return out;
}

/** 由 `{segments, value}` 叶子列表构造树；同一键以后出现者为准 */
export function buildTree(entries) {
  const root = {};
  for (const entry of entries) {
    const segs = entry.segments;
    let cur = root;
    for (let i = 0; i < segs.length - 1; i += 1) {
      const seg = segs[i];
      if (!isPlainObject(cur[seg])) cur[seg] = {};
      cur = cur[seg];
    }
    const last = segs[segs.length - 1];
    if (last === undefined) continue;
    cur[last] = entry.value;
  }
  return root;
}

/**
 * 宽松的语义版本比较：按 '.' 分段取前导数字比较，缺失段按 0。
 * @returns {-1|0|1}
 */
export function compareVersions(a, b) {
  const norm = (v) =>
    String(v)
      .trim()
      .replace(/^[vV]/, '')
      .split('.')
      .map((seg) => {
        const m = seg.match(/^(\d+)/);
        return m ? Number(m[1]) : Number.NaN;
      });
  const A = norm(a);
  const B = norm(b);
  const n = Math.max(A.length, B.length);
  for (let i = 0; i < n; i += 1) {
    const x = Number.isFinite(A[i]) ? A[i] : 0;
    const y = Number.isFinite(B[i]) ? B[i] : 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 进程是否仍存活（EPERM 视为存活） */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
