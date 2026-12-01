import { CatalogStore } from './catalog-store.js';
import { resolveCombination } from './select.js';

/**
 * 组合发现服务：把目录适配器（CatalogStore 或静态目录）与核心解析器装配起来，
 * 供 CLI、HTTP 服务或其他 Node 进程内调用使用。
 *
 * @param {Object} [options]
 * @param {CatalogStore} [options.store] 已有的版本化目录存储
 * @param {unknown} [options.catalog] 静态目录（数组或目录对象）；未提供 store 时据此创建
 * @param {unknown} [options.entries] 静态端点数组
 * @param {() => Date|number|string} [options.clock] 传给 CatalogStore 的可控时钟
 * @returns {{ resolve: (request: unknown) => Record<string, any>, updateCatalog: (input: unknown, meta?: Record<string, unknown>) => unknown, getCatalog: (version?: string) => unknown, store: CatalogStore }}
 */
export function createDiscoveryService(options = {}) {
  const store =
    options.store ??
    new CatalogStore({
      catalog: options.catalog,
      entries: options.entries,
      clock: options.clock,
    });

  return {
    store,
    /** 执行一次组合发现；请求中的 catalogVersion 可固定到历史目录版本。 */
    resolve(request) {
      return store.resolve(request);
    },
    /** 更新目录（适配器推送新快照）。 */
    updateCatalog(input, meta) {
      return store.update(input, meta);
    },
    /** 读取当前或指定版本的目录快照。 */
    getCatalog(version) {
      return store.getSnapshot(version);
    },
  };
}

export { resolveCombination };
