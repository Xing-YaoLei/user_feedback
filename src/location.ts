/**
 * 来源位置与绑定失败模型。
 *
 * 所有绑定/解析失败都必须带来源位置（path 变量名、query 键+出现序号、
 * JSON Pointer），失败时不调用 RPC 适配器。
 */

/** 来源种类：路径变量 / 查询参数 / JSON 请求体。 */
export type SourceKind = 'path' | 'query' | 'body';

/** 字段来源的精确位置，可序列化为 JSON。 */
export interface SourceLocation {
  kind: SourceKind;
  /** path: 路径变量名；query: 查询参数键（保留原始拼写）；body: JSON Pointer（RFC 6901 风格，根为 ""）。 */
  ref: string;
  /** 仅 query：该键第几次出现（0 起，按请求行出现顺序）。 */
  occurrence?: number;
  /** 实际用于匹配的键路径（body/query 可能是别名或点路径）。 */
  spelledPath?: string[];
}

/** 统一错误码，便于调用方按码分支处理。 */
export type IssueCode =
  | 'BODY_INVALID_JSON'
  | 'BODY_NOT_OBJECT'
  | 'BODY_NULL_FORBIDDEN'
  | 'UNKNOWN_FIELD'
  | 'OCCUPIED_BY_PATH'
  | 'OCCUPIED_BY_BODY'
  | 'SCALAR_REPEATED'
  | 'MULTIPLE_SOURCES'
  | 'SPELLING_CONFLICT'
  | 'ONEOF_CONFLICT'
  | 'TYPE_MISMATCH'
  | 'NULL_NOT_ALLOWED'
  | 'ENUM_VALUE_INVALID'
  | 'INT64_OUT_OF_RANGE'
  | 'BYTES_BASE64_INVALID'
  | 'BOOL_LITERAL_INVALID'
  | 'QUERY_ON_MESSAGE_FORBIDDEN';

/** 单条绑定问题：消息 + 位置 + 规范字段路径（若可定位到契约字段）。 */
export interface BindingIssue {
  code: IssueCode;
  message: string;
  /** 规范字段路径（契约原名，点分）；无法关联契约字段时省略。 */
  fieldPath?: string;
  location: SourceLocation;
}

/** 绑定失败结果：永不抛出，由 ok=false 表达，携带全部已收集问题。 */
export interface BindingFailure {
  ok: false;
  issues: BindingIssue[];
  /** 已解析到的来源图（可能不完整），便于失败时复核各字段来自哪里。 */
  partialSourceMap: FieldSourceMapView;
}

/** 单字段来源条目（来源图的最小单位）。 */
export interface FieldSourceEntry {
  fieldPath: string;
  canonicalPath: string[];
  kind: SourceKind;
  location: SourceLocation;
  /** 标量重复字段：该值在序列中的下标（query 按出现顺序）。 */
  repeatedIndex?: number;
  /** 显式 null 的标记，区别于“缺失”。 */
  explicitNull?: boolean;
  /** 子树（message / repeated message）标记。 */
  subtree?: boolean;
}

/** 来源图视图：字段路径 -> 来源条目列表（顺序即收集顺序）。 */
export type FieldSourceMapView = Record<string, FieldSourceEntry[]>;

/** 把 SourceLocation 渲染成人类可读的单串位置。 */
export function formatLocation(loc: SourceLocation): string {
  switch (loc.kind) {
    case 'path':
      return `path:${loc.ref}`;
    case 'query': {
      const occ = loc.occurrence === undefined ? '' : `#${loc.occurrence}`;
      return `query:${loc.ref}${occ}`;
    }
    case 'body':
      return `body:${loc.ref === '' ? '/' : loc.ref}`;
  }
}
