'use strict';

/**
 * 最终字段路径工具。
 *
 * 路径在整个模块中统一为「字符串段数组」，例如：
 *   ['database', 'port']
 *   ['services', 1, 'name']
 * 同时接受点分字符串（'database.port'）与方括号下标（'services[0].name'）。
 */

const SEGMENT_SEPARATOR = '\u0001';

/**
 * 把多种路径表示规范化为字符串段数组。
 * @param {string|Array<string|number>|null|undefined} input
 * @returns {string[]}
 */
function parsePath(input) {
  if (input == null) return [];
  if (Array.isArray(input)) {
    return input.map((segment, index) => {
      if (segment == null) {
        throw new TypeError(`路径第 ${index} 段为空: ${JSON.stringify(input)}`);
      }
      return String(segment);
    });
  }
  if (typeof input === 'string') {
    const path = input.trim();
    if (path === '') return [];
    return parsePathString(path);
  }
  throw new TypeError(`不支持的路径类型 ${typeof input}: ${JSON.stringify(input)}`);
}

function parsePathString(path) {
  const segments = [];
  // 支持 a.b.c、a[0].b、a['b-c']、a["b-c"]
  const tokenRe = /([^.[\]]+)|\[(\d+)\]|\['((?:\\.|[^'\\])*)'\]|\["((?:\\.|[^"\\])*)"\]/g;
  let match;
  let consumed = 0;
  while ((match = tokenRe.exec(path)) !== null) {
    const token = match[0];
    if (match.index !== consumed && path.slice(consumed, match.index).replace(/\s/g, '') !== '') {
      // 允许点分隔；其余悬空字符（如多余的 ]）直接报错，避免静默吞路径
      const gap = path.slice(consumed, match.index);
      if (!/^\.\s*$/.test(gap)) {
        throw new TypeError(`无法解析路径 "${path}"：在 "${gap}" 附近存在非法字符`);
      }
    }
    if (match[1] !== undefined) {
      segments.push(match[1].trim());
    } else if (match[2] !== undefined) {
      segments.push(match[2]);
    } else if (match[3] !== undefined) {
      segments.push(unescapeBracketString(match[3], "'"));
    } else if (match[4] !== undefined) {
      segments.push(unescapeBracketString(match[4], '"'));
    }
    consumed = tokenRe.lastIndex;
  }
  const tail = path.slice(consumed).trim();
  if (tail !== '' && tail !== '.') {
    throw new TypeError(`无法解析路径 "${path}"：末尾残留 "${tail}"`);
  }
  if (segments.length === 0) {
    // 例如输入 "[0]" 已被处理；走到这里说明是纯点号之类
    throw new TypeError(`无法解析路径 "${path}"`);
  }
  return segments;
}

function unescapeBracketString(raw) {
  return raw.replace(/\\(.)/g, (_, ch) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    if (ch === 'r') return '\r';
    return ch;
  });
}

/** 路径的稳定 Map 键。 */
function pathKey(segments) {
  return segments.map(String).join(SEGMENT_SEPARATOR);
}

/**
 * 把段数组渲染为面向用户的最终路径，数字段渲染为方括号下标。
 * @param {Array<string|number>} segments
 * @returns {string}
 */
function formatPath(segments) {
  const list = (segments || []).map(String);
  let out = '';
  for (const segment of list) {
    if (/^\d+$/.test(segment) && out !== '') {
      out += `[${segment}]`;
    } else if (out === '') {
      out = segment;
    } else if (/^[A-Za-z_$][\w$]*$/.test(segment)) {
      out += `.${segment}`;
    } else {
      out += `[${JSON.stringify(segment)}]`;
    }
  }
  return out;
}

/**
 * 沿普通对象/数组读取值。找不到时返回 { found:false }，不抛异常。
 * @returns {{found:boolean, value:any}}
 */
function readPath(root, segments) {
  let current = root;
  for (const rawSegment of segments) {
    const segment = String(rawSegment);
    if (current == null || typeof current !== 'object') return { found: false, value: undefined };
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index];
    } else if (Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

/** 判断值是否为普通对象（非数组、非 null、非类实例）。 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

module.exports = {
  parsePath,
  pathKey,
  formatPath,
  readPath,
  isPlainObject,
  SEGMENT_SEPARATOR,
};
