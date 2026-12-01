/**
 * 引用表达式的词法工具。
 *
 * 引用路径由 `.` 分段，支持数组下标：
 *   "timeout"                 -> ["timeout"]            （定义方组件内的自有项）
 *   "db.pool.idleTimeout"    -> ["db","pool","idleTimeout"]
 *   "list[0].id"             -> ["list","0","id"]
 *   "matrix[2][1]"           -> ["matrix","2","1"]
 */

import { AssemblyError, CODES } from './errors.js';

export const REF_KEY = '$ref';

/** 判断一个节点是否为唯一的 `{ "$ref": "..." }` 引用标记。 */
export function isRefMarker(node) {
  return node !== null
    && typeof node === 'object'
    && !Array.isArray(node)
    && typeof node[REF_KEY] === 'string'
    && Object.keys(node).length === 1;
}

/**
 * 解析引用路径为段数组。
 * @param {string} expr
 * @returns {string[]}
 */
export function parsePath(expr) {
  if (typeof expr !== 'string') {
    throw new AssemblyError(CODES.INVALID_REFERENCE, `引用表达式必须是字符串，收到 ${typeof expr}`, { reference: expr });
  }
  const text = expr.trim();
  if (!text) {
    throw new AssemblyError(CODES.INVALID_REFERENCE, '引用表达式为空', { reference: expr });
  }

  const segments = [];
  for (const part of text.split('.')) {
    if (part === '') {
      throw new AssemblyError(CODES.INVALID_REFERENCE, `引用 "${expr}" 中存在空路径段（多余的点）`, { reference: expr });
    }
    const match = /^([^[\]]*)((?:\[\d+])*)$/.exec(part);
    if (!match) {
      throw new AssemblyError(
        CODES.INVALID_REFERENCE,
        `引用 "${expr}" 的路径段 "${part}" 非法（仅支持点分键与 [数字] 下标）`,
        { reference: expr },
      );
    }
    const [, keyPart, indexPart] = match;
    if (keyPart !== '') segments.push(keyPart);
    for (const index of indexPart.matchAll(/\[(\d+)]/g)) {
      segments.push(index[1]);
    }
    if (keyPart === '' && indexPart === '') {
      throw new AssemblyError(CODES.INVALID_REFERENCE, `引用 "${expr}" 含有空段`, { reference: expr });
    }
  }

  if (segments.length === 0) {
    throw new AssemblyError(CODES.INVALID_REFERENCE, `引用 "${expr}" 没有任何路径段`, { reference: expr });
  }
  return segments;
}

/**
 * 沿已求值对象按段下行。
 * @returns {{ ok: true, value: unknown } | { ok: false, failedSegment: string, depth: number }}
 */
export function walkPath(value, segments) {
  let current = value;
  for (let depth = 0; depth < segments.length; depth += 1) {
    const segment = segments[depth];
    if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return { ok: false, failedSegment: segment, depth };
    }
    current = current[segment];
  }
  return { ok: true, value: current };
}

const TEMPLATE_SOURCE = String.raw`\{\{\s*([^{}]+?)\s*\}\}`;

/** 若整个字符串就是一个 `{{ expr }}`，返回去掉外壳的表达式；否则返回 null。 */
export function exactTemplateExpression(text) {
  if (typeof text !== 'string' || !text.includes('{{')) return null;
  const match = new RegExp(String.raw`^\s*${TEMPLATE_SOURCE}\s*$`).exec(text);
  return match ? match[1].trim() : null;
}

/** 找出字符串中所有 `{{ expr }}` 模板。 */
export function findTemplates(text) {
  if (typeof text !== 'string') return [];
  return [...text.matchAll(new RegExp(TEMPLATE_SOURCE, 'g'))].map((m) => ({
    raw: m[0],
    expression: m[1].trim(),
    index: m.index,
  }));
}
