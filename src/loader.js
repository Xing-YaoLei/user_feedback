/**
 * 文件系统数据适配器：从工作区内的 JSON 组件文件/目录加载组件。
 *
 * 所有被加载的数据都来自调用方给定的路径（本仓库的 examples/ 与 test/fixtures/），
 * 不访问网络，也不读取工作区之外的临时目录。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MemoryRegistry } from './registry.js';
import { normalizeComponent } from './schema.js';
import { AssemblyError, CODES } from './errors.js';

/**
 * 把 JSON/模块数据归一成组件数组。支持：
 * - 单个组件对象
 * - 组件数组
 * - `{ components: [...] }`
 */
export function coerceComponents(data, file) {
  let list;
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === 'object' && Array.isArray(data.components)) {
    list = data.components;
  } else if (data && typeof data === 'object') {
    list = [data];
  } else {
    throw new AssemblyError(CODES.INVALID_COMPONENT, `组件文件 ${file} 的内容不是组件对象、组件数组或 { components: [] }`);
  }
  return list.map((component) => normalizeComponent(component, file));
}

/** 加载单个 JSON 组件文件（根清单或组件定义均可）。 */
export function loadComponentFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new AssemblyError(CODES.COMPONENT_NOT_FOUND, `无法读取组件文件 ${file}：${error.message}`, { path: file });
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new AssemblyError(CODES.INVALID_COMPONENT, `组件文件 ${file} 不是合法 JSON：${error.message}`, { path: file });
  }
  return coerceComponents(data, file);
}

/** 加载根清单文件并返回其中的第一个组件（根组件）。 */
export function loadManifest(file) {
  const components = loadComponentFile(file);
  return components[0];
}

/**
 * 扫描目录下的 `.json` 文件并注册全部组件（不递归子目录，避免误读）。
 * @returns {MemoryRegistry}
 */
export function loadComponentsFromDirectory(dir) {
  const registry = new MemoryRegistry();
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    throw new AssemblyError(CODES.COMPONENT_NOT_FOUND, `无法读取组件目录 ${dir}：${error.message}`, { path: dir });
  }

  for (const entry of entries) {
    if (!entry.isFile() || extname(entry.name) !== '.json') continue;
    const file = join(dir, entry.name);
    for (const component of loadComponentFile(file)) {
      registry.register(component);
    }
  }
  return registry;
}

/** 加载单个 JS/MJS 组件模块（默认导出组件/数组/{components}），支持函数型项。 */
export async function loadComponentModule(file) {
  const module = await import(pathToFileURL(file).href);
  const data = module.default ?? module.component ?? module.components ?? module;
  return coerceComponents(data, file);
}

/** 目录加载的异步版：除 JSON 外同时加载 .js/.mjs 组件模块。 */
export async function loadComponentsFromDirectoryAsync(dir) {
  const registry = new MemoryRegistry();
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = extname(entry.name);
    const file = join(dir, entry.name);
    if (ext === '.json') {
      for (const component of loadComponentFile(file)) registry.register(component);
    } else if (ext === '.js' || ext === '.mjs') {
      for (const component of await loadComponentModule(file)) registry.register(component);
    }
  }
  return registry;
}
