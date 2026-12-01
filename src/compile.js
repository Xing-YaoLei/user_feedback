'use strict';

/**
 * 逐层声明编译器。
 *
 * 输入：按优先级从低到高排列的 layer 数组（数组顺序即合并顺序，后者覆盖前者），
 * 每个 layer 含若干 operation，每个 operation 携带自己的文件位置 location。
 *
 * 支持三类操作：
 *   set     —— 标量/字段覆盖（按 path 写入；对象/数组值会展开为带溯源的节点树）
 *   append  —— 向列表 path 追加一个元素（元素位置 = 该 append 操作的位置）
 *   delete  —— 删除字段（留下墓碑，位置 = 删除操作的位置）；
 *              对列表还可用 match 选择器或数字下标删除单个元素（元素标记为已删除）
 *
 * 编译产物同时包含：
 *   value          —— 最终合并后的普通配置（JSON 安全）
 *   root           —— 与值同构的溯源节点树（内部结构）
 *   operations     —— 按应用顺序排列的操作记录
 *   deletions      —— 所有删除操作的生效情况
 *   getField()     —— 读取最终字段 + 真正产出它的声明 ref
 *   listElements() —— 最终仍存在的列表元素（含各自声明位置与最终下标）
 *   explainMissing()—— 字段缺失时定位「使它消失」的删除操作（含祖先删除）
 */

const { parsePath, formatPath, readPath, isPlainObject } = require('./path');
const { normalizeLocation } = require('./location');
const { CompileError } = require('./errors');
const { isDeepStrictEqual } = require('node:util');

const OP_ALIASES = Object.freeze({
  set: 'set',
  override: 'set',
  assign: 'set',
  write: 'set',
  put: 'set',
  overwrite: 'set',
  append: 'append',
  push: 'append',
  add: 'append',
  appendElement: 'append',
  insert: 'append',
  delete: 'delete',
  remove: 'delete',
  unset: 'delete',
  erase: 'delete',
  drop: 'delete',
});

function cloneValue(value) {
  if (value === undefined || value === null) return value;
  const type = typeof value;
  if (type !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function toIndexSegment(segment) {
  if (segment === null || segment === undefined) return null;
  const text = String(segment);
  if (!/^\d+$/.test(text)) return null;
  const index = Number(text);
  return Number.isSafeInteger(index) ? index : null;
}

// ---- 溯源节点（与最终值同构） ----

function objectNode(ref) {
  return { kind: 'object', ref: ref ?? null, children: new Map() };
}

function listNode(ref) {
  return { kind: 'list', ref: ref ?? null, items: [] };
}

function scalarNode(value, ref) {
  return { kind: 'scalar', value, ref };
}

function tombstoneNode(ref, deletedPath) {
  return { kind: 'tombstone', ref, deletedBy: ref, deletedPath: deletedPath ? [...deletedPath] : null };
}

function makeItem(node, ref, ctx) {
  return { uid: `el-${++ctx.uid}`, node, ref, dead: false, deletedBy: null };
}

function nodeFromValue(value, ref, ctx) {
  if (Array.isArray(value)) {
    const node = listNode(ref);
    node.items = value.map((itemValue) => makeItem(nodeFromValue(itemValue, ref, ctx), ref, ctx));
    return node;
  }
  if (isPlainObject(value)) {
    const node = objectNode(ref);
    for (const [key, childValue] of Object.entries(value)) {
      node.children.set(key, nodeFromValue(childValue, ref, ctx));
    }
    return node;
  }
  return scalarNode(cloneValue(value), ref);
}

// ---- 输入规范化 ----

function normalizeLayers(input) {
  let layers = input;
  if (!Array.isArray(layers)) {
    if (input && Array.isArray(input.layers)) layers = input.layers;
    else {
      throw new CompileError('compileLayers 接收逐层声明数组，或 { layers: [...] }', {
        code: 'bad-layers-input',
      });
    }
  }
  return layers.map((layer, layerIndex) => normalizeLayer(layer, layerIndex));
}

function normalizeLayer(layer, layerIndex) {
  if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
    throw new CompileError(`第 ${layerIndex + 1} 层声明必须是对象`, { code: 'bad-layer' });
  }
  const rawOperations = layer.operations ?? layer.ops ?? layer.declarations ?? [];
  if (!Array.isArray(rawOperations)) {
    throw new CompileError(`层 "${layer.name ?? layer.id ?? layerIndex}" 的 operations 必须是数组`, {
      code: 'bad-operations',
    });
  }
  return {
    layerIndex,
    id: layer.id ?? layer.layerId ?? layer.name ?? `layer-${layerIndex}`,
    name: layer.name ?? layer.id ?? `layer-${layerIndex}`,
    source: layer.source ?? layer.file ?? layer.filePath ?? null,
    order: layer.order ?? layer.priority ?? null,
    rawOperations,
  };
}

function normalizeSelector(selector) {
  if (selector == null) return null;
  if (typeof selector === 'function') return selector;
  if (isPlainObject(selector)) return { ...selector };
  throw new CompileError('delete 的 match/where 选择器必须是对象（字段等值）或函数 (element) => boolean', {
    code: 'bad-selector',
  });
}

function normalizeOperation(raw, layer, opIndex) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CompileError(`层 "${layer.name}" 第 ${opIndex + 1} 个操作必须是对象`, {
      code: 'bad-operation',
    });
  }
  const rawOpName = raw.op ?? raw.type ?? raw.action ?? raw.kind;
  const op = OP_ALIASES[String(rawOpName ?? '').toLowerCase()];
  if (!op) {
    throw new CompileError(
      `层 "${layer.name}" 第 ${opIndex + 1} 个操作的类型 "${rawOpName}" 不受支持；仅支持 set / append / delete`,
      { code: 'unknown-operation', operation: safeShape(raw) },
    );
  }

  const pathInput = raw.path ?? raw.target ?? raw.keyPath ?? raw.key ?? raw.field;
  let path;
  try {
    path = parsePath(pathInput);
  } catch (err) {
    throw new CompileError(`${err.message}（层 "${layer.name}" 第 ${opIndex + 1} 个操作）`, {
      code: 'bad-path',
      cause: err,
    });
  }
  if (path.length === 0 && op !== 'set' && op !== 'delete') {
    throw new CompileError(`append 操作必须指定列表路径（层 "${layer.name}" 第 ${opIndex + 1} 个操作）`, {
      code: 'bad-path',
    });
  }

  let location = null;
  const nestedLocation = raw.location ?? raw.loc ?? raw.position ?? raw.at;
  if (nestedLocation != null) {
    location = normalizeLocation(nestedLocation, layer.source);
  } else if (raw.file != null || raw.filePath != null || raw.line != null || raw.startLine != null || raw.column != null) {
    // 位置字段直接平铺在操作上：{ file, line, column }
    location = normalizeLocation(
      {
        file: raw.file ?? raw.filePath ?? layer.source,
        line: raw.line ?? raw.startLine,
        column: raw.column ?? raw.col,
        endLine: raw.endLine,
        endColumn: raw.endColumn,
      },
      layer.source,
    );
  } else if (layer.source) {
    location = { file: layer.source };
  } else {
    location = { file: '<unknown>' };
  }

  const ref = {
    seq: -1,
    layerIndex: layer.layerIndex,
    layerId: layer.id,
    layerName: layer.name,
    opIndex,
    op,
    opId: raw.id ?? raw.opId ?? raw.declarationId ?? null,
    path,
    location,
  };

  const hasValue = Object.prototype.hasOwnProperty.call(raw, 'value') ||
    Object.prototype.hasOwnProperty.call(raw, 'item') ||
    Object.prototype.hasOwnProperty.call(raw, 'element') ||
    Object.prototype.hasOwnProperty.call(raw, 'data');

  return {
    ...ref,
    ref,
    value: hasValue ? raw.value ?? raw.item ?? raw.element ?? raw.data : undefined,
    match: normalizeSelector(raw.match ?? raw.where ?? raw.selector ?? raw.filter),
    raw,
  };
}

function safeShape(raw) {
  try {
    return JSON.parse(JSON.stringify(raw, (key, value) => (typeof value === 'function' ? '[Function]' : value)));
  } catch {
    return String(raw);
  }
}

function pathConflict(op, segments, segment, reason) {
  return new CompileError(
    `操作 ${op.op} ${formatPath(segments)} 无法在段 "${segment}" 处继续：${reason}（位置 ${formatLoc(op.location)}）`,
    {
      code: 'path-conflict',
      path: formatPath(segments),
      segment: String(segment),
      location: op.location,
      seq: op.seq,
    },
  );
}

function formatLoc(location) {
  if (!location) return '<unknown>';
  return `${location.file ?? '<unknown>'}${location.line != null ? `:${location.line}` : ''}`;
}

// ---- 树遍历 ----

function resolveNode(root, segments) {
  let current = root;
  for (const rawSegment of segments) {
    const segment = String(rawSegment);
    if (!current) return null;
    if (current.kind === 'object') {
      current = current.children.get(segment) ?? null;
    } else if (current.kind === 'list') {
      const index = toIndexSegment(segment);
      if (index == null || index < 0 || index >= current.items.length) return null;
      current = current.items[index].node;
    } else {
      return null;
    }
  }
  return current;
}

function materialize(node) {
  if (!node) return undefined;
  switch (node.kind) {
    case 'object': {
      const out = {};
      for (const [key, child] of node.children) {
        if (child.kind === 'tombstone') continue;
        const value = materialize(child);
        if (value !== undefined) out[key] = value;
      }
      return out;
    }
    case 'list':
      return node.items.filter((item) => !item.dead).map((item) => materialize(item.node));
    case 'scalar':
      return cloneValue(node.value);
    case 'tombstone':
      return undefined;
    default:
      return undefined;
  }
}

function selectorMatches(value, selector) {
  if (typeof selector === 'function') return Boolean(selector(value));
  if (!isPlainObject(selector)) return false;
  return Object.entries(selector).every(([key, expected]) => {
    const { found, value: actual } = readPath(value, parsePath(key));
    if (!found) return false;
    return isDeepStrictEqual(actual, expected);
  });
}

// ---- 操作应用 ----

function applyOperation(root, op, ctx, deletions) {
  if (op.op === 'set') return applySet(root, op, ctx);
  if (op.op === 'append') return applyAppend(root, op, ctx);
  if (op.op === 'delete') return applyDelete(root, op, deletions);
  throw new CompileError(`未知操作类型 "${op.op}"`, { code: 'unknown-operation', seq: op.seq });
}

function applySet(root, op, ctx) {
  const segments = op.path;
  const leaf = nodeFromValue(op.value, op.ref, ctx);

  if (segments.length === 0) {
    if (leaf.kind !== 'object') {
      throw new CompileError(`空路径的 set 操作只能写入对象，实际为 ${leaf.kind}`, {
        code: 'bad-set-root',
        location: op.location,
        seq: op.seq,
      });
    }
    root.children = leaf.children;
    root.ref = op.ref;
    root.tombstone = null;
    return;
  }

  let current = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (current.kind === 'object') {
      let next = current.children.get(segment);
      if (!next || next.kind === 'tombstone') {
        next = objectNode(op.ref);
        current.children.set(segment, next);
      }
      current = next;
    } else if (current.kind === 'list') {
      const index = toIndexSegment(segment);
      const item = index == null ? undefined : current.items[index];
      if (!item) throw pathConflict(op, segments, segment, '列表下标非法或越界');
      current = item.node;
      if (current.kind !== 'object') throw pathConflict(op, segments, segment, '路径穿过标量列表元素');
    } else {
      throw pathConflict(op, segments, segment, `路径穿过 ${current.kind} 节点`);
    }
  }

  const last = segments[segments.length - 1];
  if (current.kind === 'object') {
    current.children.set(last, leaf);
  } else if (current.kind === 'list') {
    const index = toIndexSegment(last);
    if (index == null) throw pathConflict(op, segments, last, '向列表写入需要数字下标');
    if (index > current.items.length) throw pathConflict(op, segments, last, '列表下标越界');
    if (index === current.items.length) {
      current.items.push(makeItem(leaf, op.ref, ctx));
    } else {
      current.items[index] = makeItem(leaf, op.ref, ctx);
    }
  } else {
    throw pathConflict(op, segments, last, '无法在标量节点下继续写入');
  }
}

function applyAppend(root, op, ctx) {
  const segments = op.path;
  if (segments.length === 0) {
    throw new CompileError('append 操作必须指定列表字段路径（不能追加到根）', {
      code: 'bad-append-path',
      location: op.location,
      seq: op.seq,
    });
  }

  let current = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (current.kind !== 'object') throw pathConflict(op, segments, segment, '父路径不是对象');
    let next = current.children.get(segment);
    if (!next || next.kind === 'tombstone') {
      next = objectNode(op.ref);
      current.children.set(segment, next);
    }
    current = next;
  }

  const last = segments[segments.length - 1];
  if (current.kind !== 'object') throw pathConflict(op, segments, last, '父路径不是对象');

  let targetList = current.children.get(last);
  if (!targetList || targetList.kind === 'tombstone') {
    targetList = listNode(op.ref);
    current.children.set(last, targetList);
  }
  if (targetList.kind !== 'list') {
    throw new CompileError(
      `append 目标 ${formatPath(segments)} 当前是 ${targetList.kind} 节点，不是列表；请先用 set 声明列表或修正路径（位置 ${formatLoc(op.location)}）`,
      { code: 'append-to-non-list', path: formatPath(segments), location: op.location, seq: op.seq },
    );
  }

  const itemNode = nodeFromValue(op.value, op.ref, ctx);
  targetList.items.push(makeItem(itemNode, op.ref, ctx));
}

function applyDelete(root, op, deletions) {
  const segments = op.path;
  const record = {
    seq: op.seq,
    op: 'delete',
    path: segments,
    pathText: formatPath(segments),
    layerId: op.layerId,
    layerName: op.layerName,
    opIndex: op.opIndex,
    opId: op.opId,
    location: op.location,
  };

  // 1) 选择器删除列表元素：delete { path: ['services'], match: { name: 'old' } }
  if (op.match != null) {
    const target = resolveNode(root, segments);
    if (!target || target.kind !== 'list') {
      deletions.push({ ...record, kind: 'element-selector', selector: selectorSummary(op.match), matched: 0, removed: 0, existed: false });
      return;
    }
    let matched = 0;
    let removed = 0;
    for (const item of target.items) {
      if (item.dead) continue;
      const value = materialize(item.node);
      if (selectorMatches(value, op.match)) {
        item.dead = true;
        item.deletedBy = op.ref;
        matched += 1;
        removed += 1;
      }
    }
    deletions.push({
      ...record,
      kind: 'element-selector',
      selector: selectorSummary(op.match),
      matched,
      removed,
      existed: true,
    });
    return;
  }

  // 2) 数字下标删除列表元素：delete { path: ['services', 1] }
  if (segments.length >= 2 && toIndexSegment(segments[segments.length - 1]) != null) {
    const listSegments = segments.slice(0, -1);
    const targetList = resolveNode(root, listSegments);
    const index = Number(segments[segments.length - 1]);
    if (targetList && targetList.kind === 'list') {
      const item = targetList.items[index];
      if (item && !item.dead) {
        item.dead = true;
        item.deletedBy = op.ref;
        deletions.push({ ...record, kind: 'element-index', index, matched: 1, removed: 1, existed: true });
        return;
      }
      deletions.push({ ...record, kind: 'element-index', index, matched: 0, removed: 0, existed: Boolean(item) });
      return;
    }
  }

  // 3) 字段删除：把目标节点替换为墓碑，保留删除操作作为消失原因
  if (segments.length === 0) {
    root.children.clear();
    root.ref = op.ref;
    root.tombstone = op.ref;
    deletions.push({ ...record, kind: 'field', removedPath: '', existed: true });
    return;
  }

  let current = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (current.kind !== 'object') {
      deletions.push({ ...record, kind: 'field', removed: 0, existed: false, reason: 'parent-not-object' });
      return;
    }
    const next = current.children.get(segment);
    if (!next || next.kind === 'tombstone') {
      deletions.push({ ...record, kind: 'field', removed: 0, existed: false, reason: 'missing-parent' });
      return;
    }
    current = next;
  }

  const last = segments[segments.length - 1];
  if (current.kind !== 'object') {
    deletions.push({ ...record, kind: 'field', removed: 0, existed: false, reason: 'parent-not-object' });
    return;
  }

  const existing = current.children.get(last);
  if (!existing || existing.kind === 'tombstone') {
    if (existing && existing.kind === 'tombstone') {
      // 最新一次删除是当前生效的消失原因
      existing.ref = op.ref;
      existing.deletedBy = op.ref;
      existing.deletedPath = segments;
    }
    deletions.push({
      ...record,
      kind: 'field',
      removed: 0,
      existed: false,
      reason: existing && existing.kind === 'tombstone' ? 'already-deleted' : 'missing',
    });
    return;
  }

  current.children.set(last, tombstoneNode(op.ref, segments));
  deletions.push({ ...record, kind: 'field', removedPath: formatPath(segments), existed: true, removed: 1 });
}

function selectorSummary(selector) {
  if (typeof selector === 'function') return '[Function selector]';
  return { ...selector };
}

// ---- 溯源摘要与缺失原因 ----

function refSummary(ref) {
  if (!ref) return null;
  return {
    seq: ref.seq,
    layerIndex: ref.layerIndex,
    layerId: ref.layerId,
    layerName: ref.layerName,
    opIndex: ref.opIndex,
    op: ref.op,
    opId: ref.opId,
    path: [...ref.path],
    pathText: formatPath(ref.path),
    location: ref.location ? { ...ref.location } : null,
  };
}

function tombCause(node, pathSegments) {
  const ref = node.deletedBy ?? node.ref;
  return {
    kind: 'delete',
    deletedPath: node.deletedPath ? formatPath(node.deletedPath) : formatPath(pathSegments),
    deletedPathSegments: node.deletedPath ? [...node.deletedPath] : [...pathSegments],
    location: ref?.location ? { ...ref.location } : null,
    declaration: refSummary(ref),
  };
}

function findAbsenceCause(root, segments) {
  let current = root;
  if (root.kind === 'tombstone' || root.tombstone) {
    return tombCause(root, segments);
  }
  for (let i = 0; i < segments.length; i += 1) {
    const segment = String(segments[i]);
    if (!current) break;
    if (current.kind === 'object') {
      const next = current.children.get(segment);
      if (!next) break; // 该分支从未声明
      if (next.kind === 'tombstone') {
        return tombCause(next, segments.slice(0, i + 1));
      }
      current = next;
    } else if (current.kind === 'list') {
      const index = toIndexSegment(segment);
      const item = index == null ? undefined : current.items[index];
      if (!item) break;
      if (item.dead) {
        return {
          kind: 'element-delete',
          index,
          location: item.deletedBy?.location ? { ...item.deletedBy.location } : null,
          declaration: refSummary(item.deletedBy),
        };
      }
      current = item.node;
    } else {
      break;
    }
  }
  return null;
}

// ---- 公共输出 ----

function publicLayer(layer) {
  return {
    layerIndex: layer.layerIndex,
    id: layer.id,
    name: layer.name,
    source: layer.source,
    order: layer.order,
    operationCount: layer.rawOperations.length,
  };
}

function publicOperation(op) {
  const record = {
    seq: op.seq,
    op: op.op,
    opId: op.opId,
    path: [...op.path],
    pathText: formatPath(op.path),
    layerIndex: op.layerIndex,
    layerId: op.layerId,
    layerName: op.layerName,
    opIndex: op.opIndex,
    location: op.location ? { ...op.location } : null,
  };
  if (op.op === 'set' || op.op === 'append') {
    record.value = cloneValue(op.value);
  }
  if (op.match != null) {
    record.match = typeof op.match === 'function' ? '[Function selector]' : { ...op.match };
  }
  return record;
}

/**
 * 编译逐层声明。
 * @param {Array|{layers:Array}} input 逐层声明
 * @returns {CompiledConfig}
 */
function compileLayers(input) {
  const layers = normalizeLayers(input);

  // 任一层显式给出 order 时，按 order 稳定排序；否则保持输入（从低优先级到高优先级）顺序。
  if (layers.some((layer) => layer.order != null)) {
    layers.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    layers.forEach((layer, index) => {
      layer.layerIndex = index;
    });
  }

  const ctx = { uid: 0 };
  const root = objectNode(null);
  const operations = [];
  const deletions = [];
  let seq = 0;

  for (const layer of layers) {
    layer.normalizedOperations = layer.rawOperations.map((raw, opIndex) =>
      normalizeOperation(raw, layer, opIndex),
    );
    for (const op of layer.normalizedOperations) {
      op.seq = seq;
      op.ref.seq = seq;
      seq += 1;
      operations.push(publicOperation(op));
      applyOperation(root, op, ctx, deletions);
    }
  }

  const compiled = {
    schema: 'pro239-compiled/1',
    value: materialize(root),
    /** @internal 溯源节点树，供校验器与高级调用使用 */
    root,
    layers: layers.map(publicLayer),
    operations,
    deletions,
    /** 读取最终字段及其溯源声明。 */
    getField(path) {
      const segments = parsePath(path);
      const node = resolveNode(root, segments);
      if (!node || node.kind === 'tombstone') {
        return {
          path: segments,
          pathText: formatPath(segments),
          present: false,
          value: undefined,
          ref: null,
          location: null,
          cause: findAbsenceCause(root, segments),
        };
      }
      const value = materialize(node);
      return {
        path: segments,
        pathText: formatPath(segments),
        present: true,
        value,
        ref: refSummary(node.ref),
        location: node.ref?.location ? { ...node.ref.location } : null,
        cause: null,
      };
    },
    /** 字段缺失时，返回使它消失的删除操作原因；从未声明则返回 null。 */
    explainMissing(path) {
      const segments = parsePath(path);
      return findAbsenceCause(root, segments);
    },
    /** 列出某列表路径下当前仍存在的元素（含最终下标与声明位置）。 */
    listElements(path) {
      const segments = parsePath(path);
      const pathText = formatPath(segments);
      const node = resolveNode(root, segments);
      if (!node || node.kind !== 'list') {
        return { path: segments, pathText, isList: false, elements: [], deadCount: 0, cause: findAbsenceCause(root, segments) };
      }
      const elements = [];
      let liveIndex = -1;
      for (const item of node.items) {
        if (item.dead) continue;
        liveIndex += 1;
        elements.push({
          index: liveIndex,
          rawIndex: node.items.indexOf(item),
          path: formatPath([...segments, liveIndex]),
          value: materialize(item.node),
          location: item.ref.location ? { ...item.ref.location } : null,
          declaration: refSummary(item.ref),
          uid: item.uid,
        });
      }
      return {
        path: segments,
        pathText,
        isList: true,
        elements,
        deadCount: node.items.filter((item) => item.dead).length,
      };
    },
  };

  return compiled;
}

module.exports = {
  compileLayers,
  // 内部工具导出（便于测试/适配器复用）
  parsePath,
  formatPath,
  normalizeLocation,
  materialize,
  resolveNode,
};
