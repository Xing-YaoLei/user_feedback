#!/usr/bin/env node
/**
 * confpkg CLI：配置包发布、读取、回退、片段管理与回收检查。
 * 用法见 `node bin/confpkg.js help` 或 README.md。
 * 退出码：0 成功；2 回退被链路问题阻止（链路已打印）；1 用法/运行错误。
 */
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { ConfigPackage } from './index.js';
import { SystemClock, ManualClock, parseTime } from './clock.js';
import { RollbackBlockedError, ChainProblemError } from './errors.js';
import { describeProvenance } from './format.js';

const HELP = `
confpkg —— CODE-235 配置包发布 / 读取 / 回退

全局参数：
  --data-dir <目录>     数据目录（默认 ./config-data）
  --json                 以 JSON 输出

命令：
  fragment put --file <片段.json>
      发布片段版本。文件内容：{ "name": "team.db", "version": "1.0.0",
      "content": { ... }, "refs": [ { "name": "team.cache", "spec": "latest", "mount": "cache" } ] }

  publish --app <应用ID> --draft <草稿.json> [--note <说明>]
      发布配置包。草稿：{ "values": { 应用自身小配置 }, "refs": [ 引用 ] }
      引用 spec 省略或为 "latest" 时，发布瞬间钉定到当前最新具体版本，整条链固定。

  read --app <应用ID> [--release <发布ID>] [--path <点分路径>]
      读取当前发布（或指定发布）的运行时包；--path 解释单个值的来源。

  releases --app <应用ID>
      列出应用的全部发布与钉定版本。

  rollback --app <应用ID> [--release <发布ID>] [--steps <n>]
      回退到指定发布（默认上一个发布）。链路含引用环或钉定片段已过保留期被回收时，
      打印具体链路并以退出码 2 结束，当前发布保持不变。

  inspect --release <发布ID>
      检查发布钉定链现状与阻断项。

  recycle [--retention-ms <毫秒>] [--now <毫秒或ISO时间>] [--dry-run]
      回收超过保留期的片段版本（默认保留期 30 天，时钟为系统时间）。

  help
      显示本帮助。
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

async function readJsonFile(file) {
  return JSON.parse(await readFile(path.resolve(file), 'utf8'));
}

function createPkg(args, { clock } = {}) {
  const dataDir = args['data-dir'] || path.join(process.cwd(), 'config-data');
  return new ConfigPackage({ dataDir, clock: clock ?? new SystemClock() });
}

function output(args, payload, human) {
  if (args.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${human}\n`);
  }
}

async function cmdFragment(pkg, args, rest) {
  const sub = rest[0];
  if (sub !== 'put') {
    throw new Error('用法：confpkg fragment put --file <片段.json>');
  }
  if (!args.file) throw new Error('fragment put 需要 --file <片段.json>');
  const input = await readJsonFile(args.file);
  const record = await pkg.publishFragment(input);
  output(args, record, `已发布片段 ${record.name}@${record.version}（内容哈希 ${record.contentHash.slice(0, 12)}…）`);
  return 0;
}

async function cmdPublish(pkg, args) {
  const appId = args.app;
  if (!appId) throw new Error('publish 需要 --app <应用ID>');
  if (!args.draft) throw new Error('publish 需要 --draft <草稿.json>');
  const draft = await readJsonFile(args.draft);
  const result = await pkg.publishPackage({ appId, draft, note: args.note || undefined });
  const pins = result.release.pins.map((p) => `${p.name}@${p.version}`).join(', ');
  output(
    args,
    { releaseId: result.releaseId, appId, pins: result.release.pins, values: result.runtime.values },
    [
      `已发布配置包 ${result.releaseId}（应用 ${appId}）`,
      `整条引用链已钉定：${pins || '(无片段引用)'}`,
      `运行时配置：${JSON.stringify(result.runtime.values, null, 2)}`,
      `可用 read --app ${appId} 查看，read --app ${appId} --path <路径> 解释来源。`,
    ].join('\n'),
  );
  return 0;
}

async function cmdRead(pkg, args) {
  const appId = args.app;
  if (!appId) throw new Error('read 需要 --app <应用ID>');
  const rt = pkg.readPackage(appId, { releaseId: args.release || undefined });
  if (args.path && args.path !== true) {
    const prov = rt.explain(args.path);
    if (!prov) {
      process.stderr.write(`路径 ${args.path} 不在配置包 ${rt.releaseId} 中\n`);
      return 1;
    }
    output(args, { path: args.path, value: prov.value, provenance: prov }, describeProvenance(prov));
    return 0;
  }
  if (args.json) {
    output(args, rt.toJSON(), '');
  } else {
    const lines = [
      `应用 ${appId} 当前发布 ${rt.releaseId}：`,
      JSON.stringify(rt.values, null, 2),
      '',
      '值来源（任意叶子均可 explain）：',
      ...rt.explainAll().map((p) => `  ${describeProvenance(p)}`),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return 0;
}

async function cmdReleases(pkg, args) {
  const appId = args.app;
  if (!appId) throw new Error('releases 需要 --app <应用ID>');
  const list = pkg.listReleases(appId);
  output(
    args,
    list,
    list.length === 0
      ? `应用 ${appId} 暂无发布`
      : list
          .map((r) => `${r.current ? '*' : ' '} ${r.id}  seq=${r.seq}  ${new Date(r.createdAt).toISOString()}  钉定: ${r.pins.join(', ') || '(无)'}`)
          .join('\n'),
  );
  return 0;
}

async function cmdRollback(pkg, args) {
  const appId = args.app;
  if (!appId) throw new Error('rollback 需要 --app <应用ID>');
  const options = {};
  if (args.release && args.release !== true) options.releaseId = args.release;
  if (args.steps && args.steps !== true) options.steps = Number(args.steps);
  try {
    const result = await pkg.rollback(appId, options);
    output(
      args,
      { ok: true, appId, fromReleaseId: result.fromReleaseId, releaseId: result.releaseId, values: result.runtime.values },
      `回退成功：应用 ${appId} 已从 ${result.fromReleaseId} 切回 ${result.releaseId}，\n` +
        `回退读取的是该发布钉定的确切片段版本：\n${JSON.stringify(result.runtime.values, null, 2)}`,
    );
    return 0;
  } catch (err) {
    if (err instanceof RollbackBlockedError) {
      process.stderr.write(`${err.message}\n`);
      if (args.json) process.stderr.write(`${JSON.stringify({ blocked: true, appId: err.appId, releaseId: err.releaseId, blockers: err.blockers, currentReleaseId: err.currentReleaseId }, null, 2)}\n`);
      return 2;
    }
    throw err;
  }
}

async function cmdInspect(pkg, args) {
  if (!args.release) throw new Error('inspect 需要 --release <发布ID>');
  const report = pkg.inspectRelease(args.release);
  output(
    args,
    report,
    report.ok
      ? `发布 ${report.releaseId}（应用 ${report.appId}）链路完整，钉定：${report.pins.map((p) => `${p.name}@${p.version}`).join(', ')}`
      : `发布 ${report.releaseId} 链路存在 ${report.blockers.length} 个阻断问题：\n${report.blockers.map((b) => `  - ${b.code}: ${(b.chain || []).join(' → ')}`).join('\n')}`,
  );
  return report.ok ? 0 : 2;
}

async function cmdRecycle(pkg, args) {
  const options = {};
  if (args['retention-ms'] && args['retention-ms'] !== true) options.retentionMs = Number(args['retention-ms']);
  if (args.now && args.now !== true) options.now = parseTime(args.now, pkg.clock.now());
  if (args['dry-run']) options.dryRun = true;
  const result = await pkg.recycleExpired(options);
  output(
    args,
    result,
    `回收${result.dryRun ? '预演（未删除）' : '完成'}：保留期 ${result.retentionMs}ms，判定时间 ${new Date(result.now).toISOString()}，回收 ${result.recycled.length} 个版本：\n` +
      result.recycled.map((r) => `  - ${r.name}@${r.version}（createdAt=${new Date(r.createdAt).toISOString()}）`).join('\n'),
  );
  return 0;
}

export async function runCli(argv) {
  const [cmd, ...rest] = argv;
  const args = parseArgs(rest);
  if (!cmd || cmd === 'help' || args.help) {
    process.stdout.write(HELP);
    return 0;
  }

  // recycle 允许用 --now 注入可控时间；其余命令用系统时钟（测试直接走库）
  let clock;
  if (cmd === 'recycle' && args.now && args.now !== true) {
    clock = new ManualClock(parseTime(args.now, Date.now()));
  }
  const pkg = createPkg(args, { clock });

  try {
    switch (cmd) {
      case 'fragment':
        return await cmdFragment(pkg, args, rest);
      case 'publish':
        return await cmdPublish(pkg, args);
      case 'read':
        return await cmdRead(pkg, args);
      case 'releases':
        return await cmdReleases(pkg, args);
      case 'rollback':
        return await cmdRollback(pkg, args);
      case 'inspect':
        return await cmdInspect(pkg, args);
      case 'recycle':
        return await cmdRecycle(pkg, args);
      default:
        process.stderr.write(`未知命令：${cmd}\n${HELP}`);
        return 1;
    }
  } catch (err) {
    if (err instanceof ChainProblemError) {
      process.stderr.write(`${err.message}\n`);
      return 1;
    }
    process.stderr.write(`错误：${err?.stack || err?.message || String(err)}\n`);
    return 1;
  }
}
