/**
 * 声明式 HTTP -> RPC 绑定内核。
 *
 * 合成顺序与占用规则（路径、查询、JSON 体不靠“最后写入者”覆盖）：
 *   1. 路径注解把路径变量绑定到字段路径（叶子标量），这些字段被路径占用；
 *   2. body 注解选择“整份请求体”或“一个记录子树”，子树内全部字段被 body 占用；
 *   3. 查询仅允许绑定未被路径占用、也不在 body 选择范围内的字段；
 *   4. 同一字段多来源、原名与别名两种拼写同现、标量收到重复输入均报冲突；
 *   5. 重复字段按查询出现顺序收集；oneof 跨来源也至多一个成员；
 *   6. 全部来源合成与校验通过后，才把结果交给 RPC 适配器；失败只回来源位置，不发请求。
 */

import type {
  FieldContract,
  RecordContract,
  ContractRegistry,
} from './contract.ts';
import {
  type BindingIssue,
  type BindingFailure,
  type FieldSourceEntry,
  type FieldSourceMapView,
  type SourceLocation,
} from './location.ts';
import { parseScalarFromJson, parseScalarFromString } from './scalars.ts';
import { escapePointerToken, type ResolvedRequest } from './router.ts';

/** body 绑定方式：整份请求体 / 一个记录子树（字段路径）/ 无 body。 */
export type BodyBinding =
  | { mode: 'whole' }
  | { mode: 'field'; fieldPath: string[] }
  | { mode: 'none' };

/** 路由的 HTTP 绑定声明。 */
export interface RouteBinding {
  method: string;
  pathTemplate: string;
  /** 根契约记录名。 */
  requestRecord: string;
  /** 路径变量 -> 规范字段路径（叶子标量）。 */
  path: Record<string, string[]>;
  body: BodyBinding;
}

/** 绑定成功结果。 */
export interface BindingSuccess {
  ok: true;
  /** 合成后的请求消息（契约原名作为键；int64 为 bigint，bytes 为 Uint8Array）。 */
  message: Record<string, unknown>;
  /** 实际字段来源图。 */
  sourceMap: FieldSourceMapView;
  /** 扁平来源条目（顺序即收集顺序），便于直接渲染来源图。 */
  sources: FieldSourceEntry[];
}

export type BindingOutcome = BindingSuccess | BindingFailure;

/** 内部收集单元：带解析值与来源位置的字段条目。 */
interface CollectedEntry extends FieldSourceEntry {
  value: unknown;
}

interface BindState {
  registry: ContractRegistry;
  binding: RouteBinding;
  request: ResolvedRequest;
  issues: BindingIssue[];
  entries: CollectedEntry[];
  /** 被路径占用的规范字段路径集合。 */
  pathOccupied: Set<string>;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export function bindRequest(
  registry: ContractRegistry,
  binding: RouteBinding,
  request: ResolvedRequest,
): BindingOutcome {
  validateBinding(registry, binding);

  const state: BindState = {
    registry,
    binding,
    request,
    issues: [],
    entries: [],
    pathOccupied: new Set(),
  };

  // 0. JSON 体本身无法解析：直接失败，不做后续合成。
  if (request.bodyIssue) {
    return fail(state, request.bodyIssue);
  }

  // 1. 路径变量 -> 字段。
  collectPathEntries(state);

  // 2. JSON 体：整份或子树。
  collectBodyEntries(state);

  // 3. 查询参数：仅绑定未被占用的字段。
  collectQueryEntries(state);

  // 4. 跨条目冲突（多来源 / 拼写 / oneof）。
  detectCrossEntryConflicts(state);

  if (state.issues.length > 0) {
    return fail(state);
  }

  // 5. 合成请求消息。
  const rootRecord = registry.getRecord(binding.requestRecord);
  const message = assembleRecord(rootRecord, state.entries, '', state);

  return {
    ok: true,
    message,
    sourceMap: buildSourceMap(state.entries),
    sources: state.entries.map(stripValue),
  };
}

function fail(state: BindState, extra?: BindingIssue): BindingFailure {
  if (extra) state.issues.push(extra);
  return {
    ok: false,
    issues: [...state.issues],
    partialSourceMap: buildSourceMap(state.entries),
  };
}

// ---------------------------------------------------------------------------
// 绑定声明静态校验（编程错误：注册路由时即抛出）
// ---------------------------------------------------------------------------

function validateBinding(registry: ContractRegistry, binding: RouteBinding): void {
  const root = registry.getRecord(binding.requestRecord);

  for (const [variable, fieldPath] of Object.entries(binding.path)) {
    const field = walkFieldPath(registry, root, fieldPath);
    if (!field) {
      throw new Error(`路径变量 ${variable} 绑定了不存在的字段路径: ${fieldPath.join('.')}`);
    }
    if (field.kind === 'message') {
      throw new Error(`路径变量 ${variable} 只能绑定标量叶子字段: ${fieldPath.join('.')}`);
    }
    if (field.repeated) {
      throw new Error(`路径变量 ${variable} 不能绑定重复字段: ${fieldPath.join('.')}`);
    }
  }

  if (binding.body.mode === 'field') {
    const field = walkFieldPath(registry, root, binding.body.fieldPath);
    if (!field) {
      throw new Error(`body 子树绑定了不存在的字段路径: ${binding.body.fieldPath.join('.')}`);
    }
    if (field.kind !== 'message') {
      throw new Error(`body 子树必须是消息字段: ${binding.body.fieldPath.join('.')}`);
    }
    const occupied = binding.body.fieldPath.join('.');
    for (const [variable, fieldPath] of Object.entries(binding.path)) {
      if (isPathUnder(fieldPath, binding.body.fieldPath)) {
        throw new Error(
          `路径变量 ${variable} 的字段 ${fieldPath.join('.')} 位于 body 子树 ${occupied} 内，来源静态冲突`,
        );
      }
    }
  }

  // whole 模式与路径变量允许共存：路径字段被路径占用，body 若再次提供
  // 同名字段会在 walkBodyRecord 中以 MULTIPLE_SOURCES 检出（运行时冲突，而非静态禁止）。
}

/** 沿字段路径行走（仅按原名），返回末端字段；任一段不存在返回 undefined。 */
function walkFieldPath(
  registry: ContractRegistry,
  root: RecordContract,
  path: string[],
): FieldContract | undefined {
  let record = root;
  let field: FieldContract | undefined;
  for (const seg of path) {
    field = record.fields.find((f) => f.name === seg);
    if (!field) return undefined;
    if (field.kind !== 'message') {
      // 非消息字段后不能再有路径段。
      if (seg !== path[path.length - 1]) return undefined;
      return field;
    }
    if (seg === path[path.length - 1]) return field;
    record = registry.getRecord(field.typeRef!);
  }
  return field;
}

/** 沿实际拼写（可含别名）行走，返回末端字段与规范路径。 */
function walkSpelling(
  registry: ContractRegistry,
  root: RecordContract,
  spelledPath: string[],
): { field: FieldContract; canonical: string[] } | undefined {
  let record = root;
  const canonical: string[] = [];
  for (let i = 0; i < spelledPath.length; i++) {
    const field = registry.resolveField(record, spelledPath[i]!);
    if (!field) return undefined;
    canonical.push(field.name);
    const last = i === spelledPath.length - 1;
    if (!last) {
      if (field.kind !== 'message' || field.repeated) return undefined;
      record = registry.getRecord(field.typeRef!);
    } else {
      return { field, canonical };
    }
  }
  return undefined;
}

function isPathUnder(path: string[], prefix: string[]): boolean {
  if (path.length < prefix.length) return false;
  return prefix.every((seg, i) => path[i] === seg);
}

// ---------------------------------------------------------------------------
// 1. 路径变量收集
// ---------------------------------------------------------------------------

function collectPathEntries(state: BindState): void {
  const { registry, binding, request, issues } = state;
  const root = registry.getRecord(binding.requestRecord);

  for (const [variable, fieldPath] of Object.entries(binding.path)) {
    const raw = request.pathVariables[variable];
    if (raw === undefined) {
      issues.push({
        code: 'UNKNOWN_FIELD',
        message: `路径变量 ${variable} 在实际请求路径中缺失`,
        fieldPath: fieldPath.join('.'),
        location: { kind: 'path', ref: variable },
      });
      continue;
    }
    const field = walkFieldPath(registry, root, fieldPath)!;
    const parsed = parseScalarFromString(field, raw, registry);
    const location: SourceLocation = {
      kind: 'path',
      ref: variable,
      spelledPath: [...fieldPath],
    };
    if (!parsed.ok) {
      issues.push({ ...parsed, fieldPath: fieldPath.join('.'), location });
      continue;
    }
    state.pathOccupied.add(fieldPath.join('.'));
    state.entries.push({
      fieldPath: fieldPath.join('.'),
      canonicalPath: [...fieldPath],
      kind: 'path',
      location,
      value: parsed.value,
    });
  }
}

// ---------------------------------------------------------------------------
// 2. body 收集
// ---------------------------------------------------------------------------

function collectBodyEntries(state: BindState): void {
  const { registry, binding, request, issues } = state;
  if (binding.body.mode === 'none') {
    if (request.body !== undefined) {
      issues.push({
        code: 'OCCUPIED_BY_BODY',
        message: '该路由声明不接受请求体，但请求携带了 JSON 体',
        location: { kind: 'body', ref: '' },
      });
    }
    return;
  }

  if (request.body === undefined) return; // 无 body：字段按“缺失”处理。

  if (binding.body.mode === 'whole') {
    if (request.body === null) {
      issues.push({
        code: 'BODY_NULL_FORBIDDEN',
        message: '整份请求体不能为 null（根记录不可空）',
        location: { kind: 'body', ref: '' },
      });
      return;
    }
    if (typeof request.body !== 'object' || Array.isArray(request.body)) {
      issues.push({
        code: 'BODY_NOT_OBJECT',
        message: `整份请求体必须是 JSON 对象，收到 ${Array.isArray(request.body) ? 'array' : typeof request.body}`,
        location: { kind: 'body', ref: '' },
      });
      return;
    }
    const root = registry.getRecord(binding.requestRecord);
    walkBodyRecord(state, root, request.body as Record<string, unknown>, [], '');
    return;
  }

  // field 模式：body 的 JSON 根就是被绑定的记录子树值。
  const subPath = binding.body.fieldPath;
  const subField = walkFieldPath(registry, registry.getRecord(binding.requestRecord), subPath)!;
  const subRecord = registry.getRecord(subField.typeRef!);
  const pointer = '/' + subPath.map(escapePointerToken).join('/');
  const subValue = request.body;

  if (subValue === undefined) return; // 子树缺失：合法，按缺失处理。
  if (subValue === null) {
    if (!registry.isNullable(subField)) {
      issues.push({
        code: 'NULL_NOT_ALLOWED',
        message: `消息字段 ${subPath.join('.')} 不接受显式 null`,
        fieldPath: subPath.join('.'),
        location: { kind: 'body', ref: pointer },
      });
    } else {
      state.entries.push({
        fieldPath: subPath.join('.'),
        canonicalPath: [...subPath],
        kind: 'body',
        location: { kind: 'body', ref: pointer, spelledPath: [...subPath] },
        value: null,
        explicitNull: true,
        subtree: true,
      });
    }
    return;
  }
  if (typeof subValue !== 'object' || Array.isArray(subValue)) {
    issues.push({
      code: 'TYPE_MISMATCH',
      message: `body 子树 ${subPath.join('.')} 必须是 JSON 对象，收到 ${Array.isArray(subValue) ? 'array' : typeof subValue}`,
      fieldPath: subPath.join('.'),
      location: { kind: 'body', ref: pointer },
    });
    return;
  }
  walkBodyRecord(state, subRecord, subValue as Record<string, unknown>, [...subPath], pointer);
}

/** 递归遍历 body 中的记录值，产出条目。 */
function walkBodyRecord(
  state: BindState,
  record: RecordContract,
  value: Record<string, unknown>,
  canonicalPrefix: string[],
  pointerPrefix: string,
): void {
  const { registry, issues } = state;
  const seenSpellings = new Map<string, 'name' | 'jsonName'>();

  for (const [spelling, raw] of Object.entries(value)) {
    const field = registry.resolveField(record, spelling);
    if (!field) {
      issues.push({
        code: 'UNKNOWN_FIELD',
        message: `记录 ${record.name} 不存在字段 ${JSON.stringify(spelling)}`,
        location: {
          kind: 'body',
          ref: pointerPrefix + '/' + escapePointerToken(spelling),
          spelledPath: [...canonicalPrefix, spelling],
        },
      });
      continue;
    }

    // 原名/别名拼写冲突（同一记录层级两种拼写同现）。
    const usedSpelling = seenSpellings.get(field.name);
    const thisSpelling = registry.spellingOf(field, spelling);
    if (usedSpelling && usedSpelling !== thisSpelling) {
      issues.push({
        code: 'SPELLING_CONFLICT',
        message: `字段 ${[...canonicalPrefix, field.name].join('.')} 的原名与 JSON 别名同时出现`,
        fieldPath: [...canonicalPrefix, field.name].join('.'),
        location: {
          kind: 'body',
          ref: pointerPrefix + '/' + escapePointerToken(spelling),
          spelledPath: [...canonicalPrefix, spelling],
        },
      });
    } else {
      seenSpellings.set(field.name, thisSpelling);
    }

    const canonicalPath = [...canonicalPrefix, field.name];
    const pointer = pointerPrefix + '/' + escapePointerToken(spelling);
    const fieldPath = canonicalPath.join('.');
    const location: SourceLocation = {
      kind: 'body',
      ref: pointer,
      spelledPath: [...canonicalPrefix, spelling],
    };

    // 路径占用优先：body 不得写入路径字段。
    if (state.pathOccupied.has(fieldPath)) {
      issues.push({
        code: 'MULTIPLE_SOURCES',
        message: `字段 ${fieldPath} 已被路径变量占用，请求体不得再次提供`,
        fieldPath,
        location,
      });
      continue;
    }

    // 显式 null：与“缺失”区分。
    if (raw === null) {
      if (!registry.isNullable(field)) {
        issues.push({
          code: 'NULL_NOT_ALLOWED',
          message: `字段 ${fieldPath} 不接受显式 null`,
          fieldPath,
          location,
        });
        continue;
      }
      state.entries.push({
        fieldPath,
        canonicalPath,
        kind: 'body',
        location,
        value: null,
        explicitNull: true,
        subtree: field.kind === 'message',
      });
      continue;
    }

    if (field.kind === 'message') {
      const childRecord = registry.getRecord(field.typeRef!);
      if (field.repeated) {
        if (!Array.isArray(raw)) {
          issues.push({
            code: 'TYPE_MISMATCH',
            message: `重复消息字段 ${fieldPath} 需要 JSON 数组，收到 ${typeof raw}`,
            fieldPath,
            location,
          });
          continue;
        }
        const parsedArray: unknown[] = [];
        for (let i = 0; i < raw.length; i++) {
          const elem = raw[i];
          const elemLoc: SourceLocation = {
            kind: 'body',
            ref: `${pointer}/${i}`,
            spelledPath: [...canonicalPrefix, spelling],
          };
          if (elem === null || typeof elem !== 'object' || Array.isArray(elem)) {
            issues.push({
              code: 'TYPE_MISMATCH',
              message: `重复消息字段 ${fieldPath} 的第 ${i} 个元素必须是对象`,
              fieldPath,
              location: elemLoc,
            });
            parsedArray.push(undefined);
            continue;
          }
          const subState: BindState = { ...state, issues: [], entries: [] };
          walkBodyRecord(
            subState,
            childRecord,
            elem as Record<string, unknown>,
            canonicalPath,
            `${pointer}/${i}`,
          );
          state.issues.push(...subState.issues);
          state.entries.push(...subState.entries);
          parsedArray.push(
            assembleRecord(childRecord, subState.entries, canonicalPath.join('.') + '.', state),
          );
        }
        state.entries.push({
          fieldPath,
          canonicalPath,
          kind: 'body',
          location,
          value: parsedArray,
          subtree: true,
        });
      } else {
        if (typeof raw !== 'object' || Array.isArray(raw)) {
          issues.push({
            code: 'TYPE_MISMATCH',
            message: `消息字段 ${fieldPath} 需要 JSON 对象，收到 ${Array.isArray(raw) ? 'array' : typeof raw}`,
            fieldPath,
            location,
          });
          continue;
        }
        walkBodyRecord(
          state,
          childRecord,
          raw as Record<string, unknown>,
          canonicalPath,
          pointer,
        );
      }
      continue;
    }

    // 标量字段。
    if (field.repeated) {
      if (!Array.isArray(raw)) {
        issues.push({
          code: 'TYPE_MISMATCH',
          message: `重复字段 ${fieldPath} 需要 JSON 数组，收到 ${typeof raw}`,
          fieldPath,
          location,
        });
        continue;
      }
      const values: unknown[] = [];
      for (let i = 0; i < raw.length; i++) {
        const r = parseScalarFromJson(field, raw[i], registry);
        const elemLoc: SourceLocation = {
          kind: 'body',
          ref: `${pointer}/${i}`,
          spelledPath: [...canonicalPrefix, spelling],
        };
        if (!r.ok) {
          issues.push({ ...r, fieldPath, location: elemLoc });
          continue;
        }
        values.push(r.value);
      }
      state.entries.push({
        fieldPath,
        canonicalPath,
        kind: 'body',
        location,
        value: values,
        repeatedIndex: 0,
      });
      continue;
    }

    const r = parseScalarFromJson(field, raw, registry);
    if (!r.ok) {
      issues.push({ ...r, fieldPath, location });
      continue;
    }
    state.entries.push({
      fieldPath,
      canonicalPath,
      kind: 'body',
      location,
      value: r.value,
    });
  }
}

// ---------------------------------------------------------------------------
// 3. 查询收集（只绑未被路径/body 占用的字段）
// ---------------------------------------------------------------------------

function collectQueryEntries(state: BindState): void {
  const { registry, binding, request, issues } = state;
  const root = registry.getRecord(binding.requestRecord);

  // 每个记录层级：字段原名 -> 已出现拼写（检测两种拼写同现）。
  const spellingsByLevel = new Map<string, Map<string, 'name' | 'jsonName'>>();
  const getLevel = (levelPath: string) => {
    let m = spellingsByLevel.get(levelPath);
    if (!m) {
      m = new Map();
      spellingsByLevel.set(levelPath, m);
    }
    return m;
  };

  for (const occ of request.query) {
    const spelledPath = occ.key.split('.');
    const walked = walkSpelling(registry, root, spelledPath);
    const levelKey = spelledPath.slice(0, -1).join('.');
    const location: SourceLocation = {
      kind: 'query',
      ref: occ.key,
      occurrence: occ.occurrence,
      spelledPath,
    };

    if (!walked) {
      issues.push({
        code: 'UNKNOWN_FIELD',
        message: `查询参数 ${JSON.stringify(occ.key)} 无法匹配契约字段`,
        location,
      });
      continue;
    }

    const { field, canonical } = walked;
    const fieldPath = canonical.join('.');

    // 拼写冲突：同一层级同字段原名与别名都出现。
    const level = getLevel(levelKey);
    const thisSpelling = registry.spellingOf(field, spelledPath[spelledPath.length - 1]!);
    const prevSpelling = level.get(field.name);
    if (prevSpelling && prevSpelling !== thisSpelling) {
      issues.push({
        code: 'SPELLING_CONFLICT',
        message: `字段 ${fieldPath} 的原名与 JSON 别名在查询中同时出现`,
        fieldPath,
        location,
      });
    } else if (!prevSpelling) {
      level.set(field.name, thisSpelling);
    }

    if (field.kind === 'message') {
      issues.push({
        code: 'QUERY_ON_MESSAGE_FORBIDDEN',
        message: `查询参数只能绑定标量叶子字段，${fieldPath} 是消息字段`,
        fieldPath,
        location,
      });
      continue;
    }

    // 占用检查：路径字段、body 子树范围。
    if (state.pathOccupied.has(fieldPath)) {
      issues.push({
        code: 'OCCUPIED_BY_PATH',
        message: `字段 ${fieldPath} 已由路径变量绑定，查询不得再提供`,
        fieldPath,
        location,
      });
      continue;
    }
    if (binding.body.mode !== 'none' && isQueryInBodyRange(binding.body, canonical)) {
      issues.push({
        code: 'OCCUPIED_BY_BODY',
        message: `字段 ${fieldPath} 位于 body 绑定范围内，查询不得再提供`,
        fieldPath,
        location,
      });
      continue;
    }

    const existing = state.entries.filter((e) => e.fieldPath === fieldPath);
    if (!field.repeated && existing.length > 0) {
      // 标量重复输入：冲突，不靠最后写入者覆盖；不再解析后续值。
      issues.push({
        code: 'SCALAR_REPEATED',
        message: `标量字段 ${fieldPath} 在查询中重复出现（第 ${occ.occurrence} 次），标量不接受重复输入`,
        fieldPath,
        location,
      });
      continue;
    }

    const parsed = parseScalarFromString(field, occ.value, registry);
    if (!parsed.ok) {
      issues.push({ ...parsed, fieldPath, location });
      continue;
    }

    state.entries.push({
      fieldPath,
      canonicalPath: canonical,
      kind: 'query',
      location,
      value: parsed.value,
      ...(field.repeated ? { repeatedIndex: existing.length } : {}),
    });
  }
}

function isQueryInBodyRange(body: BodyBinding, canonical: string[]): boolean {
  if (body.mode === 'whole') return true;
  if (body.mode === 'field') return isPathUnder(canonical, body.fieldPath);
  return false;
}

// ---------------------------------------------------------------------------
// 4. 跨条目冲突：多来源 + oneof
// ---------------------------------------------------------------------------

function detectCrossEntryConflicts(state: BindState): void {
  const byField = new Map<string, CollectedEntry[]>();
  for (const e of state.entries) {
    const list = byField.get(e.fieldPath);
    if (list) list.push(e);
    else byField.set(e.fieldPath, [e]);
  }

  for (const [fieldPath, list] of byField) {
    const sources = new Set(list.map((e) => e.kind));
    if (sources.size > 1) {
      for (const e of list) {
        state.issues.push({
          code: 'MULTIPLE_SOURCES',
          message: `字段 ${fieldPath} 同时来自多个来源: ${[...sources].join(', ')}`,
          fieldPath,
          location: e.location,
        });
      }
    }
  }

  // oneof：按“记录层级 + 组名”聚合，跨来源也至多一个成员。
  const root = state.registry.getRecord(state.binding.requestRecord);
  const groups = new Map<string, { field: FieldContract; entry: CollectedEntry }[]>();
  for (const e of state.entries) {
    const owner = findOneofOwner(state.registry, root, e.canonicalPath);
    if (!owner) continue;
    const key = owner.ownerPath.join('.') + '#' + owner.field.oneof;
    const g = groups.get(key);
    if (g) g.push({ field: owner.field, entry: e });
    else groups.set(key, [{ field: owner.field, entry: e }]);
  }
  for (const [key, members] of groups) {
    const distinctFields = new Set(members.map((m) => m.field.name));
    if (distinctFields.size > 1) {
      for (const m of members) {
        state.issues.push({
          code: 'ONEOF_CONFLICT',
          message: `oneof 组 ${key.split('#')[1]} 同时有多个成员被赋值: ${[...distinctFields].join(', ')}`,
          fieldPath: m.entry.fieldPath,
          location: m.entry.location,
        });
      }
    }
  }
}

function findOneofOwner(
  registry: ContractRegistry,
  root: RecordContract,
  canonicalPath: string[],
): { ownerPath: string[]; field: FieldContract } | undefined {
  let record = root;
  const ownerPath: string[] = [];
  for (let i = 0; i < canonicalPath.length; i++) {
    const field = record.fields.find((f) => f.name === canonicalPath[i]);
    if (!field) return undefined;
    if (i === canonicalPath.length - 1) {
      return field.oneof ? { ownerPath, field } : undefined;
    }
    if (field.kind !== 'message') return undefined;
    record = registry.getRecord(field.typeRef!);
    ownerPath.push(field.name);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 5. 消息组装
// ---------------------------------------------------------------------------

function assembleRecord(
  record: RecordContract,
  entries: CollectedEntry[],
  prefix: string,
  state: BindState,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const doneOneof = new Set<string>();

  for (const field of record.fields) {
    const fieldPath = prefix + field.name;
    const own = entries.filter((e) => e.fieldPath === fieldPath);
    const hasNested = entries.some(
      (e) => e.fieldPath !== fieldPath && e.fieldPath.startsWith(fieldPath + '.'),
    );
    if (own.length === 0 && !hasNested) continue; // 缺失：不出现在输出中。

    if (field.oneof) {
      if (doneOneof.has(field.oneof)) continue;
      doneOneof.add(field.oneof);
    }

    const entry = own[0];

    if (entry?.explicitNull) {
      out[field.name] = null;
      continue;
    }

    if (field.kind === 'message') {
      if (field.repeated) {
        out[field.name] = entry ? entry.value : [];
      } else if (entry?.subtree) {
        out[field.name] = entry.value;
      } else {
        const childRecord = state.registry.getRecord(field.typeRef!);
        out[field.name] = assembleRecord(childRecord, entries, fieldPath + '.', state);
      }
      continue;
    }

    if (field.repeated) {
      if (entry?.kind === 'query') {
        // 查询重复字段：按出现顺序收集。
        out[field.name] = own
          .slice()
          .sort((a, b) => (a.repeatedIndex ?? 0) - (b.repeatedIndex ?? 0))
          .map((e) => e.value);
      } else {
        out[field.name] = entry ? entry.value : [];
      }
      continue;
    }

    if (entry) out[field.name] = entry.value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 来源图
// ---------------------------------------------------------------------------

function buildSourceMap(entries: CollectedEntry[]): FieldSourceMapView {
  const map: FieldSourceMapView = {};
  for (const e of entries) {
    const list = map[e.fieldPath];
    if (list) list.push(stripValue(e));
    else map[e.fieldPath] = [stripValue(e)];
  }
  return map;
}

function stripValue(e: CollectedEntry): FieldSourceEntry {
  const { value: _value, ...rest } = e;
  return rest;
}
