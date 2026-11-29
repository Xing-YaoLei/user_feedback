/** JSON Pointer（RFC 6901）与实例/Schema 路径工具。 */

/** 按 RFC 6901 转义单个 reference token。 */
export function encodeToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** 还原单个 reference token。 */
export function decodeToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

/** 拼接实例路径：joinPath('/a', 'b') -> '/a/b'；根路径为 ''。 */
export function joinInstancePath(base: string, token: string | number): string {
  return `${base}/${encodeToken(String(token))}`;
}

/**
 * 拼接 Schema 路径。Schema 路径以 '#' 开头，根为 '#'。
 * joinSchemaPath('#', 'anyOf', 0) -> '#/anyOf/0'
 */
export function joinSchemaPath(base: string, ...tokens: (string | number)[]): string {
  let out = base;
  for (const token of tokens) {
    out = `${out}/${encodeToken(String(token))}`;
  }
  return out;
}

/**
 * 解析本地 $ref（形如 '#/$defs/node' 或 '#'）为节点 pointer（不含前导 '#'）。
 * 非本地引用或格式非法时返回 null。
 */
export function parseLocalRef(ref: string): string | null {
  if (typeof ref !== 'string' || ref.length === 0 || ref[0] !== '#') {
    return null;
  }
  const fragment = ref.slice(1);
  if (fragment === '' || fragment === '/') {
    return '';
  }
  if (fragment[0] !== '/') {
    return null;
  }
  // 逐 token 解码后再按规范重新编码，保证与节点 pointer 表精确匹配。
  const parts = fragment.slice(1).split('/');
  let pointer = '';
  for (const raw of parts) {
    if (raw.includes('#')) {
      return null;
    }
    pointer += `/${encodeToken(decodeToken(raw))}`;
  }
  return pointer;
}

/** 解析后的 $ref 目标坐标。 */
export interface RefTargetCoords {
  /** 目标文档名；本地引用时等于引用所在文档名（由 currentDoc 回填）。 */
  doc: string;
  /** 目标在其文档内的 JSON Pointer（根为 ''）。 */
  pointer: string;
}

/** 仅包含片段部分（'#' 之后的内容）的解析结果，非法时返回 null。 */
function decodeFragment(fragment: string): string | null {
  if (fragment === '' || fragment === '/') {
    return '';
  }
  if (fragment[0] !== '/') {
    return null;
  }
  const parts = fragment.slice(1).split('/');
  let pointer = '';
  for (const raw of parts) {
    if (raw.includes('#')) {
      return null;
    }
    pointer += `/${encodeToken(decodeToken(raw))}`;
  }
  return pointer;
}

/**
 * 解析 $ref 字符串。
 *
 * 支持两种形态：
 *   1. '#/...' 或 '#'：当前文档内的 JSON Pointer（doc 回填为 currentDoc）；
 *   2. '文档名#/...' 或 '文档名#'：跨文档引用，文档名为 '#' 之前的部分，
 *      文档名不可为空且自身不能包含 '#'。
 *
 * 不含 '#' 的字符串（如 http(s) URI、裸指针）不属于本子集支持的形态，
 * 返回 null 由加载阶段拒绝。
 */
export function parseRef(ref: unknown, currentDoc: string): RefTargetCoords | null {
  if (typeof ref !== 'string' || ref.length === 0) {
    return null;
  }
  const hashIndex = ref.indexOf('#');
  if (hashIndex === -1) {
    return null;
  }
  // 只允许出现一个 '#'。
  if (ref.indexOf('#', hashIndex + 1) !== -1) {
    return null;
  }

  const docPart = ref.slice(0, hashIndex);
  const fragment = ref.slice(hashIndex + 1);
  const pointer = decodeFragment(fragment);
  if (pointer === null) {
    return null;
  }

  if (docPart === '') {
    // 本地引用：按当前文档解析。
    return { doc: currentDoc, pointer };
  }
  return { doc: docPart, pointer };
}

/**
 * 生成节点的规范 Schema 路径。
 * 单文档模式（doc === ''）：'#' + pointer，例如 '#/$defs/node'；
 * 多文档模式：'doc#pointer'，例如 'contracts-b#/$defs/node/type'。
 */
export function canonicalSchemaPath(doc: string, pointer: string): string {
  return doc === '' ? `#${pointer}` : `${doc}#${pointer}`;
}
