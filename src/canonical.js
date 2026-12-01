import { createHash } from 'node:crypto';

/**
 * 把任意 JSON 数据转换为键排序的规范形式。
 * 数组保持顺序（语义上无序的集合应在进入摘要前先排序）。
 * @param {unknown} value
 * @returns {unknown}
 */
export function sortCanonical(value) {
  if (Array.isArray(value)) {
    return value.map(sortCanonical);
  }
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const record = value;
    return Object.keys(record)
      .sort()
      .reduce(
        (acc, key) => {
          acc[key] = sortCanonical(record[key]);
          return acc;
        },
        /** @type {Record<string, unknown>} */ ({}),
      );
  }
  return value;
}

/**
 * 确定性 JSON 序列化：对象键按字典序排列，不依赖插入顺序。
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  return JSON.stringify(sortCanonical(value));
}

/**
 * 计算规范 JSON 的 sha256 十六进制摘要。
 * @param {unknown} value
 * @returns {string}
 */
export function sha256Hex(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/**
 * 取摘要前若干位作为短标识。
 * @param {unknown} value
 * @param {number} [length]
 * @returns {string}
 */
export function shortDigest(value, length = 12) {
  return sha256Hex(value).slice(0, length);
}

/** 字符串字典序比较（UTF-16 码元，结果确定）。 */
export function compareText(a, b) {
  const sa = String(a);
  const sb = String(b);
  if (sa < sb) return -1;
  if (sa > sb) return 1;
  return 0;
}

/** 数值升序比较。 */
export function compareNumber(a, b) {
  return Number(a) - Number(b);
}

/**
 * 按比较键数组做字典序比较；每个元素可以是 number/string。
 * @param {Array<number|string>} a
 * @param {Array<number|string>} b
 * @returns {number}
 */
export function compareKeyArray(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i];
    const bv = b[i];
    let cmp;
    if (typeof av === 'number' && typeof bv === 'number') {
      cmp = compareNumber(av, bv);
    } else {
      cmp = compareText(av, bv);
    }
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}
