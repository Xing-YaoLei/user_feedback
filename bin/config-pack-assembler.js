#!/usr/bin/env node
/**
 * config-pack-assembler CLI
 *
 * 用法：
 *   cpa assemble <root-manifest.json> [--components-dir <dir>] [--out <file>] [--no-graph]
 *   cpa validate <root-manifest.json> [--components-dir <dir>]
 *   cpa help
 *
 * 成功：stdout 输出组装结果 JSON，退出码 0。
 * 失败：stderr 输出 { ok:false, error:{ code,message,details } }，退出码 1。
 *
 * 组件目录默认取根清单所在目录下的 ./components；若该目录不存在则视为空注册表
 * （根组件可以是完全内联的）。显式传入 --components-dir 但目录不存在时按错误处理。
 */

import { parseArgs } from 'node:util';
import { resolve, dirname } from 'node:path';
import { existsSync, writeFileSync } from 'node:fs';
import { createAssembler, AssemblyError, MemoryRegistry } from '../src/index.js';
import { loadManifest, loadComponentsFromDirectory } from '../src/loader.js';

const HELP = `config-pack-assembler (cpa) —— 配置包组装器

用法:
  cpa assemble <manifest.json> [选项]   组装根组件并输出求值结果 JSON
  cpa validate <manifest.json> [选项]    只校验依赖图与全部引用（输出图摘要）
  cpa help                              显示本帮助

选项:
  --components-dir <dir>   组件 JSON 目录（默认: <manifest 目录>/components）
  --out <file>             把成功结果同时写入该文件（仍向 stdout 打印）
  --no-graph               跳过求值前的依赖图校验（仍有求值期环防护）
  -h, --help               显示帮助

退出码: 0 成功；1 组装/校验失败（诊断 JSON 写入 stderr）；2 参数错误
`;

function writeError(error) {
  const payload = error instanceof AssemblyError
    ? error.toJSON()
    : { name: 'Error', code: 'INTERNAL_ERROR', message: error?.message ?? String(error), details: {} };
  process.stderr.write(`${JSON.stringify({ ok: false, error: payload }, null, 2)}\n`);
}

function resolveComponentsDir(manifestPath, explicitDir) {
  if (explicitDir) return resolve(process.cwd(), explicitDir);
  return resolve(dirname(manifestPath), 'components');
}

function buildRegistry(componentsDir, explicit) {
  if (existsSync(componentsDir)) return loadComponentsFromDirectory(componentsDir);
  if (explicit) {
    throw new AssemblyError(
      'COMPONENT_NOT_FOUND',
      `指定的组件目录不存在：${componentsDir}`,
      { path: componentsDir },
    );
  }
  return new MemoryRegistry();
}

function summarize(result) {
  return {
    ok: true,
    command: 'validate',
    root: result.root,
    graph: result.graph,
    stats: result.stats,
    meta: result.meta,
  };
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'components-dir': { type: 'string' },
      out: { type: 'string' },
      'no-graph': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  const command = positionals[0] ?? 'assemble';
  if (values.help || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (command !== 'assemble' && command !== 'validate') {
    process.stderr.write(`未知命令 "${command}"。\n${HELP}\n`);
    return 2;
  }

  const target = positionals[1];
  if (!target) {
    process.stderr.write(`缺少根清单路径。\n${HELP}\n`);
    return 2;
  }

  const manifestPath = resolve(process.cwd(), target);
  const root = loadManifest(manifestPath);
  const componentsDir = resolveComponentsDir(manifestPath, values['components-dir']);
  const registry = buildRegistry(componentsDir, Boolean(values['components-dir']));

  const assembler = createAssembler({ registry, validateGraph: !values['no-graph'] });
  const result = assembler.assemble(root);

  if (command === 'validate') {
    process.stdout.write(`${JSON.stringify(summarize(result), null, 2)}\n`);
    return 0;
  }

  const output = { ok: true, command: 'assemble', ...result };
  const json = `${JSON.stringify(output, null, 2)}\n`;
  if (values.out) {
    writeFileSync(resolve(process.cwd(), values.out), json, 'utf8');
  }
  process.stdout.write(json);
  return 0;
}

main(process.argv.slice(2))
  .then((exitCode) => {
    process.exitCode = typeof exitCode === 'number' ? exitCode : 0;
  })
  .catch((error) => {
    writeError(error);
    process.exitCode = 1;
  });
