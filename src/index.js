/**
 * config-pack-assembler —— 配置包组装器公共入口。
 *
 * 需求要点见 README.md；核心导出：
 * - assemble / assembleSafe / createAssembler：组装入口
 * - AssemblyError / CODES：结构化错误
 * - MemoryRegistry / Registry / OverlayRegistry / normalizeRegistry：注册表适配器
 * - loadManifest / loadComponentsFromDirectory / ...：文件数据适配器
 * - analyzeGraph / Evaluator / parsePath / ...：可单独使用的内部构件
 */

export { AssemblyError, CODES, isAssemblyError } from './errors.js';
export {
  isRefMarker,
  parsePath,
  walkPath,
  exactTemplateExpression,
  findTemplates,
  REF_KEY,
} from './ref.js';
export {
  normalizeComponent,
  componentKey,
  refOf,
  parseVersionedRef,
  itemDefinition,
} from './schema.js';
export {
  Registry,
  MemoryRegistry,
  OverlayRegistry,
  normalizeRegistry,
  isRegistryLike,
  looksLikeRegistryMap,
} from './registry.js';
export { analyzeGraph } from './graph.js';
export { Evaluator } from './evaluator.js';
export {
  createAssembler,
  assemble,
  assembleSafe,
  assemblerApi,
  ENGINE_NAME,
  ENGINE_VERSION,
} from './assembler.js';
export {
  coerceComponents,
  loadComponentFile,
  loadManifest,
  loadComponentsFromDirectory,
  loadComponentModule,
  loadComponentsFromDirectoryAsync,
} from './loader.js';

import { assemblerApi } from './assembler.js';
export default assemblerApi;
