/**
 * CODE-230 组合发现接口 —— 公共 Node.js 模块入口。
 *
 * 典型用法：
 * ```js
 * import { resolveCombination } from './src/index.js';
 *
 * const result = resolveCombination(catalogEntries, request);
 * if (result.ok) console.log(result.selected);
 * else console.log(result.blockedRoles, result.conflicts, result.explanation);
 * ```
 *
 * 本包零运行时依赖，仅使用 Node.js 内置模块；要求 Node.js >= 20
 * （开发与验证环境为 Node.js 26）。
 */

export { resolveCombination, evaluateCombination, matchesCondition, SCHEMA_VERSION } from './select.js';
export {
  normalizeCatalog,
  normalizeRequest,
  normalizeEndpoint,
  normalizeCapabilityCondition,
  normalizeSeparation,
  isEndpointAvailable,
} from './normalize.js';
export { CatalogStore, loadCatalogFile, readJsonFile, clockToIso } from './catalog-store.js';
export { createDiscoveryService } from './service.js';
export { createDiscoveryServer } from './server.js';
export { discoverCombination, discoverGroup } from './client.js';
export { DiscoveryError, ErrorCodes } from './errors.js';
export { canonicalJson, sha256Hex, shortDigest } from './canonical.js';

export const VERSION = '1.0.0';
