import { ResourceLimitError } from './errors.ts';
import { canonicalSchemaPath, encodeToken, parseRef } from './pointer.ts';
import type {
  CompiledNode,
  CompiledSchema,
  JsonSchemaTypeName,
  LoadResult,
  LoadSchemaOptions,
  RawSchema,
  RawSchemaObject,
  SchemaLoadError,
} from './types.ts';

/** 加载阶段允许的 Schema 嵌套深度，防止恶意深嵌套 Schema 直接撑爆调用栈。 */
const MAX_SCHEMA_DEPTH = 500;

const VALID_TYPES: ReadonlySet<string> = new Set([
  'null',
  'boolean',
  'object',
  'array',
  'string',
  'number',
  'integer',
]);

const RECOGNIZED_KEYWORDS = [
  'type',
  'properties',
  'required',
  'items',
  '$defs',
  '$ref',
  'allOf',
  'anyOf',
  'oneOf',
  'unevaluatedProperties',
] as const;

/** 待解析的 $ref：引用所在文档、引用节点在该文档内的 pointer 与原始字符串。 */
interface PendingRef {
  doc: string;
  pointer: string;
  ref: string;
}

/**
 * 加载并编译一份或一组 Schema。
 *
 * 两种调用形态：
 *   1. loadSchema(raw)：单文档模式（保持向后兼容），文档名内部记为 ''，
 *      仅接受当前文档内的本地 '#/...' 引用；
 *   2. loadSchema({ documents, entry })：多文档模式，'#/...' 按当前文档解析，
 *      '文档名#/...' 按给定文档名与 JSON Pointer 跨文档解析。
 *
 * 加载失败（结构非法、悬空/不支持的引用、纯原地引用循环，含跨文档环）时
 * 返回 ok:false，不抛异常；资源类问题（Schema 嵌套过深）以
 * ResourceLimitError 抛出，与内容性错误区分。
 */
export function loadSchema(raw: RawSchema): LoadResult;
export function loadSchema(options: LoadSchemaOptions): LoadResult;
export function loadSchema(arg: RawSchema | LoadSchemaOptions): LoadResult {
  if (isLoadOptions(arg)) {
    // 多文档模式：用户提供的文档名必须非空且不含 '#'。
    for (const name of Object.keys(arg.documents)) {
      if (name.length === 0 || name.includes('#')) {
        return {
          ok: false,
          errors: [
            {
              doc: name,
              schemaPath: '#',
              message: `文档名必须是非空且不含 '#' 的字符串，收到: ${JSON.stringify(name)}`,
            },
          ],
        };
      }
    }
    return loadDocuments(arg.documents, arg.entry);
  }
  // 单文档模式：文档名固定为 ''，与旧版行为完全一致。
  return loadDocuments({ '': arg as RawSchema }, '');
}

function isLoadOptions(arg: unknown): arg is LoadSchemaOptions {
  return (
    typeof arg === 'object' &&
    arg !== null &&
    !Array.isArray(arg) &&
    typeof arg !== 'boolean' &&
    typeof (arg as LoadSchemaOptions).entry === 'string' &&
    typeof (arg as LoadSchemaOptions).documents === 'object' &&
    (arg as LoadSchemaOptions).documents !== null &&
    !Array.isArray((arg as LoadSchemaOptions).documents)
  );
}

function loadDocuments(
  documents: Record<string, RawSchema>,
  entry: string,
): LoadResult {
  const errors: SchemaLoadError[] = [];

  const docNames = Object.keys(documents);
  if (typeof entry !== 'string' || !Object.prototype.hasOwnProperty.call(documents, entry)) {
    return {
      ok: false,
      errors: [
        {
          doc: typeof entry === 'string' ? entry : '',
          schemaPath: '#',
          message: `入口文档名必须是 documents 中存在的键，收到: ${JSON.stringify(entry)}`,
        },
      ],
    };
  }

  /** 文档名 -> (文档内 pointer -> 编译后的对象节点)。 */
  const nodesByDoc = new Map<string, Map<string, CompiledNode>>();
  /** 文档名 -> (文档内 pointer -> 布尔 Schema)，供指向布尔 Schema 的 $ref 查找。 */
  const boolNodesByDoc = new Map<string, Map<string, boolean>>();
  const pendingRefs: PendingRef[] = [];

  for (const doc of docNames) {
    nodesByDoc.set(doc, new Map());
    boolNodesByDoc.set(doc, new Map());
  }

  const compileNode = (
    node: unknown,
    doc: string,
    pointer: string,
    depth = 0,
  ): CompiledSchema => {
    if (depth > MAX_SCHEMA_DEPTH) {
      throw new ResourceLimitError(
        'max-depth',
        '',
        MAX_SCHEMA_DEPTH,
        `Schema 嵌套深度超过限制 ${MAX_SCHEMA_DEPTH}`,
      );
    }

    if (typeof node === 'boolean') {
      boolNodesByDoc.get(doc)!.set(pointer, node);
      return node;
    }
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      errors.push({
        doc,
        schemaPath: `#${pointer}`,
        message: 'Schema 必须是布尔值或关键字对象',
      });
      return {};
    }

    const rawObj = node as RawSchemaObject;
    const compiled: CompiledNode = { doc, pointer };
    nodesByDoc.get(doc)!.set(pointer, compiled);

    for (const key of Object.keys(rawObj)) {
      if (!(RECOGNIZED_KEYWORDS as readonly string[]).includes(key)) {
        // 子集外的注解类关键字（title、description 等）直接忽略。
        continue;
      }
      const value = rawObj[key];
      switch (key) {
        case 'type': {
          const list = Array.isArray(value) ? value : [value];
          if (list.length === 0 || !list.every((t) => typeof t === 'string' && VALID_TYPES.has(t))) {
            errors.push({
              doc,
              schemaPath: `#${pointer}`,
              message: `type 必须是合法类型名或其非空数组，收到: ${JSON.stringify(value)}`,
            });
          } else {
            compiled.type = list as JsonSchemaTypeName[];
          }
          break;
        }
        case 'properties': {
          if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            errors.push({ doc, schemaPath: `#${pointer}`, message: 'properties 必须是对象' });
            break;
          }
          const map = new Map<string, CompiledSchema>();
          for (const propName of Object.keys(value as Record<string, RawSchema>)) {
            map.set(
              propName,
              compileNode(
                (value as Record<string, RawSchema>)[propName],
                doc,
                `${pointer}/properties/${encodeToken(propName)}`,
                depth + 1,
              ),
            );
          }
          compiled.properties = map;
          break;
        }
        case 'required': {
          if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
            errors.push({ doc, schemaPath: `#${pointer}`, message: 'required 必须是字符串数组' });
            break;
          }
          if (new Set(value).size !== value.length) {
            errors.push({ doc, schemaPath: `#${pointer}`, message: 'required 中存在重复字段名' });
          }
          compiled.required = [...value];
          break;
        }
        case 'items': {
          compiled.items = compileNode(value, doc, `${pointer}/items`, depth + 1);
          break;
        }
        case '$defs': {
          if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            errors.push({ doc, schemaPath: `#${pointer}`, message: '$defs 必须是对象' });
            break;
          }
          for (const defName of Object.keys(value as Record<string, RawSchema>)) {
            compileNode(
              (value as Record<string, RawSchema>)[defName],
              doc,
              `${pointer}/$defs/${encodeToken(defName)}`,
              depth + 1,
            );
          }
          break;
        }
        case '$ref': {
          if (typeof value !== 'string') {
            errors.push({ doc, schemaPath: `#${pointer}`, message: '$ref 必须是字符串' });
          } else {
            pendingRefs.push({ doc, pointer, ref: value });
          }
          break;
        }
        case 'allOf':
        case 'anyOf':
        case 'oneOf': {
          if (!Array.isArray(value)) {
            errors.push({ doc, schemaPath: `#${pointer}`, message: `${key} 必须是 Schema 数组` });
            break;
          }
          const list: CompiledSchema[] = value.map((sub, i) =>
            compileNode(sub, doc, `${pointer}/${key}/${i}`, depth + 1),
          );
          if (key === 'allOf') compiled.allOf = list;
          else if (key === 'anyOf') compiled.anyOf = list;
          else compiled.oneOf = list;
          break;
        }
        case 'unevaluatedProperties': {
          compiled.unevaluatedProperties = compileNode(
            value,
            doc,
            `${pointer}/unevaluatedProperties`,
            depth + 1,
          );
          break;
        }
      }
    }

    return compiled;
  };

  // 第一遍：逐文档编译（同名片段各自登记在所属文档的表中，天然隔离）。
  for (const doc of docNames) {
    compileNode(documents[doc], doc, '');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // 第二遍：解析所有 $ref（本地与跨文档）。
  for (const pending of pendingRefs) {
    const { doc, pointer, ref } = pending;
    const coords = parseRef(ref, doc);
    if (coords === null) {
      errors.push({
        doc,
        schemaPath: `#${pointer}`,
        message:
          `$ref 仅支持当前文档内的 JSON Pointer（'#/...'）或具名文档引用` +
          `（'文档名#/...'），收到: ${ref}`,
      });
      continue;
    }
    const targetDocNodes = nodesByDoc.get(coords.doc);
    if (targetDocNodes === undefined) {
      errors.push({
        doc,
        schemaPath: `#${pointer}`,
        message: `$ref 指向未提供的文档: ${coords.doc}（引用: ${ref}）`,
      });
      continue;
    }
    const targetNode = targetDocNodes.get(coords.pointer);
    if (targetNode === undefined) {
      // 目标可能是布尔 Schema（布尔 Schema 不产生 CompiledNode，
      // 单独登记在 boolNodesByDoc 中）。
      const boolTarget = boolNodesByDoc.get(coords.doc)!.get(coords.pointer);
      if (boolTarget === undefined) {
        errors.push({
          doc,
          schemaPath: `#${pointer}`,
          message: `$ref 指向文档 ${coords.doc} 中不存在的位置: ${ref}`,
        });
        continue;
      }
      attachRef(doc, pointer, boolTarget, coords.doc, coords.pointer);
      continue;
    }
    attachRef(doc, pointer, targetNode, coords.doc, coords.pointer);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // 第三遍：拒绝不消耗实例层级的引用循环（纯“原地”边构成的环，含跨文档环）。
  const entryRoot: CompiledSchema =
    nodesByDoc.get(entry)!.get('') ?? boolNodesByDoc.get(entry)!.get('')!;
  detectInPlaceCycles(entryRoot);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, schema: { root: entryRoot, entry } };

  function attachRef(
    doc: string,
    pointer: string,
    target: CompiledSchema,
    targetDoc: string,
    targetPointer: string,
  ): void {
    const node = nodesByDoc.get(doc)!.get(pointer);
    if (node) {
      node.refTarget = target;
      node.refDoc = targetDoc;
      node.refPointer = targetPointer;
    }
  }

  /**
   * 纯原地边（in-place edge）：$ref、allOf/anyOf/oneOf 的成员。
   * 这类边不向下进入新的实例位置；若它们构成环（即使跨越文档），求值无法
   * 借助实例层级收敛而必然无限递归，必须在加载阶段拒绝。
   * 下降边（properties 的值、items、unevaluatedProperties 的值）配合
   * 有限实例深度天然收敛，即使跨文档递归结构也合法。
   */
  function inPlaceNeighbors(node: CompiledNode): CompiledSchema[] {
    const out: CompiledSchema[] = [];
    if (node.refTarget !== undefined) out.push(node.refTarget);
    for (const list of [node.allOf, node.anyOf, node.oneOf]) {
      if (list) out.push(...list);
    }
    return out;
  }

  /** 全部邻接边（原地边 + 下降边），用于计算入口文档根的可达子图。 */
  function allNeighbors(node: CompiledNode): CompiledSchema[] {
    const out = inPlaceNeighbors(node);
    if (node.properties) out.push(...node.properties.values());
    if (node.items !== undefined) out.push(node.items);
    if (node.unevaluatedProperties !== undefined) out.push(node.unevaluatedProperties);
    return out;
  }

  function nodeKey(doc: string, pointer: string): string {
    return `${doc}#${pointer}`;
  }

  function detectInPlaceCycles(entryRoot: CompiledSchema): void {
    // 第一步：从入口文档根出发沿所有边标记可达节点（跨文档边同样遍历）。
    // 不可达的 $defs（从未被引用，含其他文档中的孤立定义）不参与任何求值，
    // 即使内部含环也不应导致加载被拒绝。
    const reachable = new Set<string>();
    const walkReachable = (schema: CompiledSchema): void => {
      if (typeof schema === 'boolean') return;
      const key = nodeKey(schema.doc, schema.pointer);
      if (reachable.has(key)) return;
      reachable.add(key);
      for (const neighbor of allNeighbors(schema)) {
        walkReachable(neighbor);
      }
    };
    walkReachable(entryRoot);

    // 第二步：仅在可达子图上沿原地边做 DFS 三色标记。
    // 0=未访问 1=在当前 DFS 栈中 2=已完成
    const state = new Map<string, 0 | 1 | 2>();
    for (const key of reachable) state.set(key, 0);

    const visit = (schema: CompiledSchema): void => {
      if (typeof schema === 'boolean') return;
      const key = nodeKey(schema.doc, schema.pointer);
      const mark = state.get(key) ?? 0;
      if (mark === 1) {
        errors.push({
          doc: schema.doc,
          schemaPath: `#${schema.pointer}`,
          message:
            '检测到不消耗实例层级的引用循环（$ref/allOf/anyOf/oneOf 构成的纯原地环，可跨文档），加载时拒绝',
        });
        return;
      }
      if (mark === 2) return;
      state.set(key, 1);
      for (const neighbor of inPlaceNeighbors(schema)) {
        visit(neighbor);
      }
      state.set(key, 2);
    };

    for (const key of reachable) {
      if ((state.get(key) ?? 0) === 0) {
        const [doc, ...rest] = key.split('#');
        const pointer = rest.join('#');
        const start = nodesByDoc.get(doc)!.get(pointer)!;
        visit(start);
      }
    }
  }
}

/** 供测试与诊断复用的规范路径工具再导出。 */
export { canonicalSchemaPath };
