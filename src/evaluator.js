/**
 * 配置项求值器。
 *
 * 关键语义（对应需求基线）：
 * 1. 词法/定义方解析：组件 X 的任何项（包括它公开给别人的项）中的裸引用，
 *    都在 X 自己的 private/public 中解析；跨组件引用必须经过 X 在
 *    dependencies 中声明的本地别名，且只能落到目标版本的 public 键。
 * 2. 版本隔离与复用：求值缓存以 `name@version` 为实例键。同一版本经多条链
 *    到达时，evaluateComponent 返回同一个已求值公开记录（对象引用相同）；
 *    不同版本即使同名也各自求值。
 * 3. 诊断：私有项越界 / 缺失项 / 路径中断 / 求值期环，均抛出带别名与
 *    定义位置的 AssemblyError。
 */

import { AssemblyError, CODES } from './errors.js';
import { isRefMarker, parsePath, walkPath, exactTemplateExpression, findTemplates } from './ref.js';
import { componentKey, refOf, parseVersionedRef, itemDefinition } from './schema.js';

export class Evaluator {
  /**
   * @param {import('./registry.js').Registry} registry
   */
  constructor(registry) {
    this.registry = registry;
    /** instanceKey(name@version) -> 已求值的 public 记录 */
    this.publicRecords = new Map();
    /** `${instanceKey}\0${visibility}\0${itemKey}` -> 已求值项 */
    this.itemCache = new Map();
    /** 正在整体求值的组件实例键（跨组件环防护） */
    this.activeComponents = new Set();
    /** 正在求值的项缓存键（组件内自引用环防护） */
    this.activeItems = new Set();
    /** 当前别名跨越链（用于运行期环诊断） */
    /** @type {Array<{alias:string,fromKey:string,toKey:string,from:object,to:object}>} */
    this.aliasTrail = [];
    this.stats = {
      componentEvaluations: 0,
      componentCacheHits: 0,
      itemEvaluations: 0,
      refResolutions: 0,
    };
  }

  /** 求值根组件的公开项，返回缓存的公开记录。 */
  evaluateRoot(rootComponent) {
    return this.evaluateComponent(rootComponent);
  }

  /**
   * 求值（或复用缓存的）组件公开面。
   * @returns {Record<string, unknown>}
   */
  evaluateComponent(component) {
    const key = componentKey(component);

    if (this.publicRecords.has(key)) {
      this.stats.componentCacheHits += 1;
      return this.publicRecords.get(key);
    }
    if (this.activeComponents.has(key)) {
      throw this.buildRuntimeCycleError(key);
    }

    this.activeComponents.add(key);
    try {
      /** @type {Record<string, unknown>} */
      const record = {};
      for (const [itemKey, node] of Object.entries(component.public ?? {})) {
        record[itemKey] = this.evaluateItem(component, key, 'public', itemKey, node);
      }
      this.publicRecords.set(key, record);
      this.stats.componentEvaluations += 1;
      return record;
    } finally {
      this.activeComponents.delete(key);
    }
  }

  /** 求值单个项（按 组件/可见性/键 记忆化，保证同一项被多处引用时结果同一）。 */
  evaluateItem(component, componentInstanceKey, visibility, itemKey, node) {
    const cacheKey = `${componentInstanceKey}\u0000${visibility}\u0000${itemKey}`;
    if (this.itemCache.has(cacheKey)) return this.itemCache.get(cacheKey);

    if (this.activeItems.has(cacheKey)) {
      throw new AssemblyError(
        CODES.CYCLE_DETECTED,
        `组件 ${componentInstanceKey} 的${visibility === 'private' ? '私有' : '公开'}项 "${itemKey}" 存在自引用环`,
        {
          cycle: {
            scope: 'within-component-item',
            component: refOf(component),
            visibility,
            itemKey,
          },
        },
      );
    }

    this.activeItems.add(cacheKey);
    this.stats.itemEvaluations += 1;
    try {
      const value = this.evaluateNode(node, component);
      this.itemCache.set(cacheKey, value);
      return value;
    } finally {
      this.activeItems.delete(cacheKey);
    }
  }

  /** 递归求值一个配置节点。 */
  evaluateNode(node, component) {
    if (node === null || node === undefined) return node;

    const type = typeof node;
    if (type === 'string') return this.evaluateString(node, component);
    if (type === 'number' || type === 'boolean' || type === 'bigint') return node;
    if (type === 'function') {
      // 受控适配器逃生舱：组件项可以是函数，收到绑定在“定义方组件”上的 scope。
      return node(this.createScope(component));
    }
    if (Array.isArray(node)) return node.map((child) => this.evaluateNode(child, component));
    if (isRefMarker(node)) return this.resolveRef(node.$ref, component);

    if (type === 'object') {
      /** @type {Record<string, unknown>} */
      const output = {};
      for (const [key, child] of Object.entries(node)) {
        output[key] = this.evaluateNode(child, component);
      }
      return output;
    }
    return node;
  }

  /** 支持 `"{{ path }}"` 整串引用（保留原始值与对象同一性）与串内插值。 */
  evaluateString(text, component) {
    const exact = exactTemplateExpression(text);
    if (exact !== null) return this.resolveRef(exact, component);

    const templates = findTemplates(text);
    if (templates.length === 0) return text;

    return text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_raw, expression) => {
      const value = this.resolveRef(expression.trim(), component);
      if (value === null || typeof value !== 'object') return String(value);
      return JSON.stringify(value);
    });
  }

  /** 传给函数型项的作用域；所有解析都绑定当前定义方组件。 */
  createScope(component) {
    return {
      name: component.name,
      version: component.version,
      location: component.location,
      resolve: (expression) => this.resolveRef(expression, component),
      ref: (expression) => this.resolveRef(expression, component),
      /** 按本组件声明的别名取依赖的已求值公开面。 */
      dependency: (alias) => {
        const rawDep = (component.dependencies ?? {})[alias];
        if (rawDep === undefined) {
          throw new AssemblyError(
            CODES.INVALID_REFERENCE,
            `组件 ${componentKey(component)} 未在 dependencies 中声明本地别名 "${alias}"`,
            { importAlias: alias, declaredIn: refOf(component) },
          );
        }
        const depRef = parseVersionedRef(rawDep, { alias, declaredIn: component });
        return this.evaluateComponent(this.registry.get(depRef.name, depRef.version));
      },
    };
  }

  /**
   * 解析一条引用表达式。首段若命中本组件声明的别名 -> 跨组件解析；
   * 否则 -> 在定义方组件的 private/public 中解析。
   */
  resolveRef(expression, component) {
    this.stats.refResolutions += 1;
    const segments = parsePath(expression);
    const [head, ...rest] = segments;
    const dependencies = component.dependencies ?? {};

    if (Object.prototype.hasOwnProperty.call(dependencies, head)) {
      return this.resolveAlias(head, rest, expression, component, dependencies[head]);
    }
    return this.resolveOwnItem(head, rest, expression, component);
  }

  /** 跨组件别名引用：校验目标版本与公开键，复用目标组件的求值结果。 */
  resolveAlias(alias, rest, expression, component, rawDependency) {
    const depRef = parseVersionedRef(rawDependency, { alias, declaredIn: component });

    let target;
    try {
      target = this.registry.get(depRef.name, depRef.version);
    } catch (error) {
      if (error instanceof AssemblyError && error.code === CODES.COMPONENT_NOT_FOUND) {
        throw new AssemblyError(
          CODES.COMPONENT_NOT_FOUND,
          `引用 "${expression}" 使用的别名 "${alias}" 指向 ${depRef.name}@${depRef.version}，但注册表中没有该版本`,
          {
            reference: expression,
            importAlias: alias,
            declaredIn: refOf(component),
            target: depRef,
          },
        );
      }
      throw error;
    }

    const edge = {
      alias,
      fromKey: componentKey(component),
      toKey: componentKey(target),
      from: refOf(component),
      to: refOf(target),
    };
    this.aliasTrail.push(edge);

    try {
      // `{ $ref: "alias" }`（无剩余路径）= 取目标版本的整个公开面。
      if (rest.length === 0) {
        return this.evaluateComponent(target);
      }

      const topKey = rest[0];
      const publicItems = target.public ?? {};
      const privateItems = target.private ?? {};

      // 可见性边界：调用方只能拿到目标版本显式公开的顶层项。
      if (!Object.prototype.hasOwnProperty.call(publicItems, topKey)) {
        const isPrivate = Object.prototype.hasOwnProperty.call(privateItems, topKey);
        const definition = itemDefinition(target, topKey, isPrivate ? 'private' : 'public');
        throw new AssemblyError(
          isPrivate ? CODES.ITEM_NOT_PUBLIC : CODES.ITEM_NOT_FOUND,
          isPrivate
            ? `导入别名 "${alias}" 指向 ${componentKey(target)}，但项 "${topKey}" 属于私有项、未在 public 中导出；调用方只能显式导入目标版本的公开项`
            : `导入别名 "${alias}" 指向 ${componentKey(target)}，但其公开项中不存在 "${topKey}"`,
          {
            reference: expression,
            importAlias: alias,
            requestedKey: topKey,
            declaredIn: refOf(component),
            target: refOf(target),
            definition,
          },
        );
      }

      const record = this.evaluateComponent(target);
      const walked = walkPath(record, rest);
      if (!walked.ok) {
        throw new AssemblyError(
          CODES.PATH_NOT_FOUND,
          `引用 "${expression}" 在 ${componentKey(target)} 的公开项 "${topKey}" 内部路径中断于段 "${walked.failedSegment}"`,
          {
            reference: expression,
            importAlias: alias,
            path: rest,
            failedSegment: walked.failedSegment,
            declaredIn: refOf(component),
            target: refOf(target),
            definition: itemDefinition(target, topKey, 'public'),
          },
        );
      }
      return walked.value;
    } finally {
      this.aliasTrail.pop();
    }
  }

  /** 定义方组件内的自有引用：先查 private 再查 public，闭包语义由此保证。 */
  resolveOwnItem(head, rest, expression, component) {
    const privateItems = component.private ?? {};
    const publicItems = component.public ?? {};

    let visibility;
    let node;
    if (Object.prototype.hasOwnProperty.call(privateItems, head)) {
      visibility = 'private';
      node = privateItems[head];
    } else if (Object.prototype.hasOwnProperty.call(publicItems, head)) {
      visibility = 'public';
      node = publicItems[head];
    } else {
      throw new AssemblyError(
        CODES.ITEM_NOT_FOUND,
        `引用 "${expression}" 在其定义组件 ${componentKey(component)} 内找不到项 "${head}"；若要引用其他组件，请先在 dependencies 中声明本地别名`,
        {
          reference: expression,
          requestedKey: head,
          declaredIn: refOf(component),
          definition: itemDefinition(component, head, 'unknown'),
        },
      );
    }

    const value = this.evaluateItem(component, componentKey(component), visibility, head, node);
    if (rest.length === 0) return value;

    const walked = walkPath(value, rest);
    if (!walked.ok) {
      throw new AssemblyError(
        CODES.PATH_NOT_FOUND,
        `引用 "${expression}" 在组件 ${componentKey(component)} 的${visibility === 'private' ? '私有' : '公开'}项 "${head}" 内路径中断于段 "${walked.failedSegment}"`,
        {
          reference: expression,
          path: rest,
          failedSegment: walked.failedSegment,
          declaredIn: refOf(component),
          definition: itemDefinition(component, head, visibility),
        },
      );
    }
    return walked.value;
  }

  /** 求值期意外重入活动组件时，从别名链中截取环并构造诊断。 */
  buildRuntimeCycleError(reenterKey) {
    const trail = this.aliasTrail;
    let start = trail.findIndex((edge) => edge.fromKey === reenterKey);
    if (start < 0) start = 0;
    const cycleEdges = trail.slice(start);
    const edges = cycleEdges.map((edge) => ({ alias: edge.alias, from: edge.from, to: edge.to }));
    return new AssemblyError(
      CODES.CYCLE_DETECTED,
      `求值时检测到跨组件引用环（重新进入 ${reenterKey}）：${cycleEdges
        .map((edge) => `别名 "${edge.alias}" ${edge.from.name}@${edge.from.version} → ${edge.to.name}@${edge.to.version}`)
        .join('；')}`,
      {
        aliases: cycleEdges.map((edge) => edge.alias),
        locations: [...new Set(cycleEdges.flatMap((edge) => [edge.from.location, edge.to.location].filter(Boolean)))],
        cycle: { edges, aliases: cycleEdges.map((edge) => edge.alias) },
      },
    );
  }
}
