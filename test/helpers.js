/**
 * 测试公共辅助：
 * - ROOT：工作区根目录；所有临时数据都放在工作区内的 .tmp-test/ 下；
 * - withTempData：每个用例独立数据目录，结束自动清理；
 * - runCli：以子进程运行 bin/confpkg.js（用于真实进程级并发/CLI 验证）；
 * - 题面标准场景构建器（三层引用链 + 可控时钟）。
 */
import path from 'node:path';
import { rm, mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ConfigPackage, ManualClock } from '../src/index.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TMP_ROOT = path.join(ROOT, '.tmp-test');

export async function withTempData(label, fn) {
  await mkdir(TMP_ROOT, { recursive: true });
  const dir = path.join(TMP_ROOT, `${label}-${process.pid}-${randomBytes(4).toString('hex')}`);
  await mkdir(dir, { recursive: true });
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function runCli(args, options = {}) {
  const cwd = options.cwd ?? ROOT;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'confpkg.js'), ...args], {
      cwd,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}` }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

export function spawnNodeScript(scriptPath, args = [], options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: options.cwd ?? ROOT,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, pid: child.pid }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr, pid: child.pid }));
  });
}

export async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** 固定时钟起点：2026-01-01T00:00:00Z */
export const T0 = Date.parse('2026-01-01T00:00:00Z');
export const DAY = 24 * 60 * 60 * 1000;
export const RETENTION_30D = 30 * DAY;

/**
 * 构建题面的三层引用链：
 *   应用 checkout --(mount edge)--> team.edge@1.0.0（第1层）
 *       --(mount mw)--> team.middleware@1.0.0（第2层）
 *           --(mount store)--> team.storage@1.0.0（第3层，最深）
 * 所有片段引用都用 latest 声明，由发布时钉版本。
 */
export async function buildThreeTierChain(pkg, clock, { storageVersion = '1.0.0', storageDsn = 'postgres://storage-old:5432/app' } = {}) {
  await pkg.publishFragment({
    name: 'team.edge',
    version: '1.0.0',
    content: { gateway: { timeoutMs: 5000 }, region: 'cn-east' },
    refs: [{ name: 'team.middleware', spec: 'latest', mount: 'mw' }],
  });
  await pkg.publishFragment({
    name: 'team.middleware',
    version: '1.0.0',
    content: { retries: 3, circuitBreaker: true },
    refs: [{ name: 'team.storage', spec: 'latest', mount: 'store' }],
  });
  await pkg.publishFragment({
    name: 'team.storage',
    version: storageVersion,
    content: { dsn: storageDsn, pool: 8, ssl: false },
    refs: [],
  });
  return {
    appId: 'checkout',
    draft: {
      values: { service: 'checkout', owner: 'platform-team', feature: { newCheckout: true } },
      refs: [{ name: 'team.edge', spec: 'latest', mount: 'edge' }],
    },
  };
}

export function createTestPkg(dir, clock = new ManualClock(T0), retentionMs = RETENTION_30D) {
  return new ConfigPackage({ dataDir: dir, clock, retentionMs });
}
