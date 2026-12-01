import { readFileSync } from 'node:fs';
import { DiscoveryError, ErrorCodes } from './errors.js';
import { normalizeCatalog } from './normalize.js';
import { resolveCombination } from './select.js';

/**
 * 把可控时钟的返回值统一为 ISO 时间字符串。
 * 支持 `Date`、毫秒数字、ISO 字符串；默认使用真实时钟。
 * @param {() => Date|number|string} clock
 * @returns {string}
 */
export function clockToIso(clock) {
  const now = clock();
  if (now instanceof Date) return now.toISOString();
  if (typeof now === 'number') return new Date(now).toISOString();
  return String(now);
}

/**
 * 版本化目录存储适配器（内存实现，便于测试与嵌入）。
 *
 * - 所有写入都经过 {@link normalizeCatalog} 规范化并计算内容 digest；
 * - `clock` 可注入（测试用 FakeClock），更新时间戳因此可控、可复现；
 * - 每次更新保留历史快照，可用 `getSnapshot(version)` 固定到某一目录版本，
 *   从而验证“目录更新后，同一份输入在固定版本上仍得到稳定选择”。
 */
export class CatalogStore {
  /**
   * @param {Object} [options]
   * @param {unknown} [options.catalog] 初始目录（数组或目录对象）
   * @param {unknown} [options.entries] 初始端点数组（与 catalog 二选一）
   * @param {string} [options.version] 初始版本号
   * @param {string} [options.updatedAt] 初始更新时间
   * @param {string} [options.source] 目录来源标识
   * @param {() => Date|number|string} [options.clock] 可控时钟
   */
  constructor(options = {}) {
    this.clock = options.clock ?? (() => new Date());
    /** @type {Array<ReturnType<typeof normalizeCatalog> & { version: string|null, updatedAt: string|null }>} */
    this.history = [];

    const initialInput = options.catalog ?? (options.entries !== undefined ? { entries: options.entries } : []);
    const normalized = normalizeCatalog(initialInput);
    /** @type {ReturnType<typeof normalizeCatalog> & { version: string|null, updatedAt: string|null }} */
    const snapshot = {
      ...normalized,
      version: options.version ?? normalized.version ?? null,
      updatedAt: options.updatedAt ?? normalized.updatedAt ?? null,
    };
    this.snapshot = snapshot;
    this.history.push(this.#clone(snapshot));
  }

  /** @private */
  #clone(snapshot) {
    return structuredClone(snapshot);
  }

  /**
   * 获取目录快照（深拷贝，调用方无法污染存储）。
   * @param {string} [version] 给定版本号时返回该历史版本；缺省返回当前版本
   * @returns {ReturnType<typeof normalizeCatalog>}
   */
  getSnapshot(version) {
    if (version === undefined) return this.#clone(this.snapshot);
    const found = this.history.find((item) => item.version === version);
    if (!found) {
      throw new DiscoveryError(
        ErrorCodes.CATALOG_VERSION_NOT_FOUND,
        `目录中不存在版本 ${version}；已知版本：${this.history.map((item) => item.version ?? '(未标注)').join(', ')}`,
        { version, knownVersions: this.history.map((item) => item.version) },
      );
    }
    return this.#clone(found);
  }

  /** 当前版本号。 */
  get version() {
    return this.snapshot.version;
  }

  /** 当前内容摘要。 */
  get digest() {
    return this.snapshot.digest;
  }

  /**
   * 用新目录更新存储。
   * @param {unknown} input 端点数组或 `{ entries, version, updatedAt, source }`
   * @param {{ version?: string, updatedAt?: string }} [meta] 显式版本/时间；时间缺省取注入时钟
   * @returns {ReturnType<typeof normalizeCatalog>} 新快照
   */
  update(input, meta = {}) {
    const normalized = normalizeCatalog(input);
    const next = {
      ...normalized,
      version: meta.version ?? normalized.version ?? this.#autoVersion(),
      updatedAt: meta.updatedAt ?? normalized.updatedAt ?? clockToIso(this.clock),
    };
    this.snapshot = next;
    this.history.push(this.#clone(next));
    return this.#clone(next);
  }

  /** @private */
  #autoVersion() {
    return `catalog-v${this.history.length + 1}`;
  }

  /**
   * 用当前（或请求指定的 catalogVersion 历史）快照执行组合发现。
   * @param {unknown} request
   * @returns {Record<string, any>}
   */
  resolve(request) {
    const pinnedVersion =
      request && typeof request === 'object' && !Array.isArray(request)
        ? /** @type {{ catalogVersion?: unknown }} */ (request).catalogVersion
        : undefined;
    const snapshot = this.getSnapshot(pinnedVersion === undefined ? undefined : String(pinnedVersion));
    return resolveCombination(snapshot, request);
  }
}

/**
 * 从 JSON 文件读取并解析 JSON。
 * @param {string} filePath
 * @returns {unknown}
 */
export function readJsonFile(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    const cause = /** @type {NodeJS.ErrnoException} */ (error);
    throw new DiscoveryError(ErrorCodes.FILE_NOT_FOUND, `无法读取文件 ${filePath}：${cause.message}`, {
      filePath,
      cause: cause.code,
    });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new DiscoveryError(ErrorCodes.JSON_PARSE_FAILED, `文件 ${filePath} 不是合法 JSON：${/** @type {Error} */ (error).message}`, {
      filePath,
    });
  }
}

/**
 * 文件目录适配器：读取目录 JSON 文件并规范化为快照。
 * @param {string} filePath
 * @returns {ReturnType<typeof normalizeCatalog>}
 */
export function loadCatalogFile(filePath) {
  return normalizeCatalog(readJsonFile(filePath));
}
