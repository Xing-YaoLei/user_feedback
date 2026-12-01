#!/usr/bin/env node
/**
 * CODE-230 组合发现接口命令行。
 *
 * 用法：
 *   combo-discover resolve --catalog <catalog.json> --request <request.json> [--compact] [--output <file>]
 *   combo-discover demo [--compact]
 *   combo-discover serve [--catalog <catalog.json>] [--port <port>] [--host <host>]
 *   combo-discover --help
 *
 * 退出码：0 选中组合；3 目录/请求合法但无可用组合（结果 ok:false）；
 *         2 参数或文件/解析错误。
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCombination } from './index.js';
import { readJsonFile } from './catalog-store.js';
import { createDiscoveryServer } from './server.js';
import { DiscoveryError } from './errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(HERE, '..', 'examples');
const DEFAULT_CATALOG = path.join(EXAMPLES_DIR, 'catalog.json');
const DEMO_REQUEST = path.join(EXAMPLES_DIR, 'request.primary-backup.json');

const HELP_TEXT = `CODE-230 组合发现接口

用法:
  node src/cli.js resolve --catalog <目录JSON> --request <请求JSON> [--compact] [--output <输出文件>]
  node src/cli.js demo [--compact]
  node src/cli.js serve [--catalog <目录JSON>] [--port <端口>] [--host <主机>]
  node src/cli.js --help

说明:
  resolve 读取目录与请求两个 JSON 文件，输出组合发现结果（含选择与中文解释）。
  退出码: 0=已选出组合; 3=存在阻塞角色/冲突约束(ok:false); 2=用法或数据错误。
  demo    使用 examples/ 下的“首选主端点只能配到同故障区备用”经典场景。
  serve   启动零依赖 HTTP 发现服务，POST /v1/combinations。
`;

/**
 * 极简参数解析：支持 `--flag value` 与布尔开关。
 * @param {string[]} argv
 * @returns {{ flags: Record<string, string|boolean>, positional: string[] }}
 */
function parseArgs(argv) {
  /** @type {Record<string, string|boolean>} */
  const flags = {};
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const inline = token.indexOf('=');
      if (inline !== -1) {
        flags[token.slice(2, inline)] = token.slice(inline + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token.startsWith('-') && token.length > 1) {
      flags[token.slice(1)] = true;
    } else {
      positional.push(token);
    }
  }
  return { flags, positional };
}

function printResult(result, compact, outputPath) {
  const text = compact ? JSON.stringify(result) : JSON.stringify(result, null, 2);
  if (outputPath) {
    writeFileSync(outputPath, `${text}\n`, 'utf8');
    process.stdout.write(`结果已写入 ${outputPath}（ok=${result.ok}）\n`);
  } else {
    process.stdout.write(`${text}\n`);
  }
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} 退出码
 */
export async function main(argv = process.argv.slice(2)) {
  const { flags, positional } = parseArgs(argv);
  if (flags.help || flags.h || positional[0] === 'help' || positional[0] === '--help') {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  const command = positional[0] ?? 'resolve';

  if (command === 'demo') {
    const catalog = readJsonFile(DEFAULT_CATALOG);
    const request = readJsonFile(DEMO_REQUEST);
    const result = resolveCombination(catalog, request);
    printResult(result, Boolean(flags.compact), typeof flags.output === 'string' ? flags.output : undefined);
    return result.ok ? 0 : 3;
  }

  if (command === 'resolve') {
    const catalogPath = typeof flags.catalog === 'string' ? flags.catalog : undefined;
    const requestPath = typeof flags.request === 'string' ? flags.request : undefined;
    if (!catalogPath || !requestPath) {
      process.stderr.write('错误：resolve 需要 --catalog <目录JSON> 与 --request <请求JSON>\n\n');
      process.stderr.write(HELP_TEXT);
      return 2;
    }
    const catalog = readJsonFile(path.resolve(catalogPath));
    const request = readJsonFile(path.resolve(requestPath));
    const result = resolveCombination(catalog, request);
    printResult(
      result,
      Boolean(flags.compact),
      typeof flags.output === 'string' ? path.resolve(flags.output) : undefined,
    );
    return result.ok ? 0 : 3;
  }

  if (command === 'serve') {
    const catalogPath =
      typeof flags.catalog === 'string' ? path.resolve(flags.catalog) : DEFAULT_CATALOG;
    const catalog = readJsonFile(catalogPath);
    const port = Number(typeof flags.port === 'string' ? flags.port : process.env.PORT ?? 8787);
    const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
    const serverHandle = createDiscoveryServer({
      catalog,
      logger: (message) => process.stderr.write(`${message}\n`),
    });
    const address = await serverHandle.start(port, host);
    process.stdout.write(`组合发现服务已启动：${address.url}（POST /v1/combinations；目录 ${catalogPath}）\n`);
    process.stdout.write(`健康检查：${address.url}/health\n`);

    const shutdown = async (signal) => {
      process.stdout.write(`\n收到 ${signal}，正在关闭服务…\n`);
      // 兜底：无论连接回收是否完成，2 秒后强制退出，避免信号处理挂住。
      const hardExit = setTimeout(() => process.exit(0), 2000);
      hardExit.unref?.();
      try {
        await serverHandle.stop();
      } catch (error) {
        process.stderr.write(`关闭服务时出错：${error instanceof Error ? error.message : String(error)}\n`);
      } finally {
        clearTimeout(hardExit);
        process.exit(0);
      }
    };
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    return 0; // 服务生命周期由信号结束；这里返回仅表示启动成功
  }

  process.stderr.write(`错误：未知命令「${command}」\n\n${HELP_TEXT}`);
  return 2;
}

// 仅在直接作为脚本运行时执行 main（被测试 import 时不触发）。
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().then(
    (exitCode) => {
      if (exitCode !== 0) process.exitCode = exitCode;
    },
    (error) => {
      if (error instanceof DiscoveryError) {
        process.stderr.write(
          `${JSON.stringify({ ok: false, error: { code: error.code, message: error.message, details: error.details } }, null, 2)}\n`,
        );
      } else {
        process.stderr.write(`未预期错误：${error instanceof Error ? error.stack : String(error)}\n`);
      }
      process.exitCode = 2;
    },
  );
}
