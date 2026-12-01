/**
 * CODE-235 配置包发布 / 读取 / 回退 —— 公共模块入口。
 *
 * @example
 * import { ConfigPackage, ManualClock } from './src/index.js';
 * const pkg = new ConfigPackage({ dataDir: './data', clock: new ManualClock() });
 */
export { ConfigPackage, DEFAULT_RETENTION_MS } from './service.js';
export { JsonStore } from './store.js';
export { SystemClock, ManualClock, parseTime } from './clock.js';
export {
  ConfigPackageError,
  ValidationError,
  NotFoundError,
  ChainProblemError,
  RollbackBlockedError,
} from './errors.js';
export {
  normalizeRef,
  buildResolvedGraph,
  analyzeReleaseGraph,
  MAX_CHAIN_DEPTH,
} from './chain.js';
export { assembleGraph, assembleRelease, ResolvedPackage } from './assembler.js';
export { renderChain, formatProblemLine, describeProvenance } from './format.js';
export {
  stableStringify,
  hashContent,
  compareVersions,
  collectLeaves,
  parseSegments,
} from './util.js';
