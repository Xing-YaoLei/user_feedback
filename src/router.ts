/**
 * 路由层。
 *
 * 职责（不做契约校验）：
 *  1. 编译 /a/:b/c 形式的路径模板，匹配时给出已解析的路径变量（原名 -> 值）。
 *  2. 解析查询串，保留每个键的多值列表与全局出现顺序（重复字段按序收集的基础）。
 *  3. 解析 JSON 请求体；非法 JSON 作为带位置的绑定问题返回，而不是抛出。
 */

import type { BindingIssue, SourceLocation } from './location.ts';

/** 一次查询参数出现：键、值、全局序号（0 起）。 */
export interface QueryOccurrence {
  key: string;
  value: string;
  occurrence: number;
}

/** 路由层解析后的请求，交给绑定内核。 */
export interface ResolvedRequest {
  method: string;
  path: string;
  /** 路径变量：变量名 -> 解码后的字符串值。 */
  pathVariables: Record<string, string>;
  /** 查询出现序列，按请求行中的出现顺序排列。 */
  query: QueryOccurrence[];
  /** 解析后的 JSON 体；无体或空体为 undefined（缺失）。 */
  body?: unknown;
  /** JSON 体解析失败时的问题（携带 body 位置）。 */
  bodyIssue?: BindingIssue;
}

/** 编译后的路径模板。 */
export interface CompiledRoute {
  method: string;
  template: string;
  variables: string[];
  match(pathname: string): Record<string, string> | undefined;
}

/** 编译路径模板，提取 :variable 段并生成匹配器。 */
export function compileRoute(method: string, template: string): CompiledRoute {
  const segments = template.split('/').filter((s) => s.length > 0);
  const variables: string[] = [];
  const staticSegments: (string | null)[] = [];

  for (const seg of segments) {
    if (seg.startsWith(':')) {
      const name = seg.slice(1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`路径变量名非法: ${seg}（模板 ${template}）`);
      }
      if (variables.includes(name)) {
        throw new Error(`路径模板存在重复变量: ${name}（模板 ${template}）`);
      }
      variables.push(name);
      staticSegments.push(null);
    } else {
      staticSegments.push(seg);
    }
  }

  return {
    method: method.toUpperCase(),
    template,
    variables,
    match(pathname: string): Record<string, string> | undefined {
      const parts = pathname.split('/').filter((s) => s.length > 0);
      if (parts.length !== segments.length) return undefined;
      const out: Record<string, string> = {};
      let varIndex = 0;
      for (let i = 0; i < segments.length; i++) {
        const staticSeg = staticSegments[i];
        const part = parts[i]!;
        if (staticSeg === null) {
          try {
            out[variables[varIndex]!] = decodeURIComponent(part);
            varIndex++;
          } catch {
            // 非法百分号编码：该路由不匹配。
            return undefined;
          }
        } else if (staticSeg !== part) {
          return undefined;
        }
      }
      return out;
    },
  };
}

/**
 * 解析查询串为有序出现序列。
 * 不使用 URLSearchParams 直接展开，以确保多值与出现顺序可复核。
 */
export function parseQuery(search: string): QueryOccurrence[] {
  const q = search.startsWith('?') ? search.slice(1) : search;
  if (q.length === 0) return [];
  const out: QueryOccurrence[] = [];
  let occurrence = 0;
  for (const pair of q.split('&')) {
    if (pair.length === 0) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    out.push({
      key: safeDecode(rawKey),
      value: safeDecode(rawValue),
      occurrence: occurrence++,
    });
  }
  return out;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** JSON Pointer 转义（RFC 6901）。 */
export function escapePointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** 解析原始请求：method/path/query/body，输出路由层视图。 */
export interface RawHttpRequest {
  method: string;
  /** 可含查询串的完整路径。 */
  url: string;
  /** 原始 JSON 体字符串；无体传 undefined。 */
  rawBody?: string;
}

export function resolveRequest(raw: RawHttpRequest): ResolvedRequest {
  const qIndex = raw.url.indexOf('?');
  const pathname = qIndex === -1 ? raw.url : raw.url.slice(0, qIndex);
  const search = qIndex === -1 ? '' : raw.url.slice(qIndex + 1);
  const query = parseQuery(search);

  const resolved: ResolvedRequest = {
    method: raw.method.toUpperCase(),
    path: pathname,
    pathVariables: {},
    query,
  };

  if (raw.rawBody !== undefined && raw.rawBody.length > 0) {
    try {
      resolved.body = JSON.parse(raw.rawBody);
    } catch (err) {
      const loc: SourceLocation = { kind: 'body', ref: '' };
      resolved.bodyIssue = {
        code: 'BODY_INVALID_JSON',
        message: `请求体不是合法 JSON: ${(err as Error).message}`,
        location: loc,
      };
    }
  }
  return resolved;
}
