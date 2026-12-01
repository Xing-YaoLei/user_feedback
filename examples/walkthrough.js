#!/usr/bin/env node
/**
 * CODE-235 端到端走查脚本（npm run demo）。
 * 用可控时钟在工作区 .tmp/demo 中完整演示题面全部情形：
 *   1. 小配置引用团队片段，片段再引用片段（三层链）；
 *   2. 草稿用 latest，发布时整条链钉到具体版本并固定组合；
 *   3. 运行时包逐值解释来源（版本 + 源内位置 + 引用链）；
 *   4. 最深片段后来更新，发新组合后回退，仍得到原版确认的值与版本；
 *   5. 引用环被识别并列出链路；
 *   6. 超过保留期回收后回退被阻止，列出具体链路，当前发布保留。
 * 脚本内含真实断言，任一不变量不成立即以非零退出。
 */
import path from 'node:path';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { ConfigPackage, ManualClock, RollbackBlockedError, ChainProblemError } from '../src/index.js';
import { describeProvenance } from '../src/format.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, '.tmp', 'demo');
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-01-01T00:00:00Z');
const RETENTION = 30 * DAY;

const line = (s = '') => process.stdout.write(`${s}\n`);
const section = (title) => line(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);

await rm(DATA_DIR, { recursive: true, force: true });
const clock = new ManualClock(T0);
const pkg = new ConfigPackage({ dataDir: DATA_DIR, clock, retentionMs: RETENTION });

// ---------- 1. 三层共用片段链 ----------
section('1. 发布团队共用片段（应用 → 第1层 → 第2层 → 第3层）');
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
  version: '1.0.0',
  content: { dsn: 'postgres://storage-old:5432/app', pool: 8, ssl: false },
});
line('已发布 team.edge@1.0.0 → team.middleware@1.0.0 → team.storage@1.0.0（后两跳在片段内以 latest 声明）');

const draft = {
  values: { service: 'checkout', owner: 'platform-team', feature: { newCheckout: true } },
  refs: [{ name: 'team.edge', spec: 'latest', mount: 'edge' }],
};

// ---------- 2. 首次发布：整条链钉版本 ----------
section('2. 应用草稿发布 r1：latest 被解析为具体版本，组合被固定');
const r1 = await pkg.publishPackage({ appId: 'checkout', draft });
line(`发布 r1 = ${r1.releaseId}`);
line(`钉定组合：${r1.release.pins.map((p) => `${p.name}@${p.version}`).join('，')}`);
assert.deepEqual(
  r1.release.pins.map((p) => p.version),
  ['1.0.0', '1.0.0', '1.0.0'],
);

// ---------- 3. 运行时读取与来源解释 ----------
section('3. 运行时读取：任意值都能解释来自哪个版本的哪一处');
const rt1 = pkg.readPackage('checkout');
line(`合并后的运行时配置：\n${JSON.stringify(rt1.values, null, 2)}`);
for (const p of ['service', 'edge.region', 'edge.gateway.timeoutMs', 'edge.mw.retries', 'edge.mw.store.dsn', 'edge.mw.store.pool']) {
  line(`  ${describeProvenance(rt1.explain(p))}`);
}
assert.equal(rt1.explain('edge.mw.store.dsn').source.version, '1.0.0');
assert.equal(rt1.explain('edge.mw.store.dsn').source.location, 'dsn');

// ---------- 4. 最深片段更新 → 发 r2 → 回退 r1 ----------
section('4. 最深层 team.storage 单独更新到 1.1.0，发布 r2 后回退 r1');
clock.advance(DAY);
await pkg.publishFragment({
  name: 'team.storage',
  version: '1.1.0',
  content: { dsn: 'postgres://storage-NEW:5432/app', pool: 16, ssl: true },
});
const r2 = await pkg.publishPackage({ appId: 'checkout', draft });
const rt2 = pkg.readPackage('checkout');
line(`r2 钉定最深层：${r2.release.pins.find((p) => p.name === 'team.storage').version}`);
line(`当前读到 dsn = ${rt2.values.edge.mw.store.dsn}（来源 ${rt2.explain('edge.mw.store.dsn').source.version}）`);
assert.equal(rt2.values.edge.mw.store.dsn, 'postgres://storage-NEW:5432/app');

const rb = await pkg.rollback('checkout', { releaseId: r1.releaseId });
const rtBack = pkg.readPackage('checkout');
line(`回退成功：${rb.fromReleaseId} → ${rb.releaseId}`);
line(`回退后 dsn = ${rtBack.values.edge.mw.store.dsn}`);
line(`来源解释：${describeProvenance(rtBack.explain('edge.mw.store.dsn'))}`);
assert.equal(rtBack.values.edge.mw.store.dsn, 'postgres://storage-old:5432/app');
assert.equal(rtBack.explain('edge.mw.store.dsn').source.version, '1.0.0');
assert.deepEqual(rtBack.values, r1.release.frozen.values, '回退值必须与 r1 发布当时实际读取的全部值一致');
line('✓ 回退得到 r1 此前实际读取的所有值，三层引用全部指向原版确认的 1.0.0 片段');

// ---------- 5. 引用环 ----------
section('5. 引用环：发布被拒绝并列出具体链路');
await pkg.publishFragment({
  name: 'demo.cycle.a',
  version: '1.0.0',
  content: { who: 'a' },
  refs: [{ name: 'demo.cycle.b', spec: '1.0.0', mount: 'b' }],
});
await pkg.publishFragment({
  name: 'demo.cycle.b',
  version: '1.0.0',
  content: { who: 'b' },
  refs: [{ name: 'demo.cycle.a', spec: '1.0.0', mount: 'a' }],
});
try {
  await pkg.publishPackage({ appId: 'cycle-app', values: {}, refs: [{ name: 'demo.cycle.a', spec: 'latest' }] });
  throw new Error('引用环发布应当失败');
} catch (err) {
  assert.ok(err instanceof ChainProblemError);
  line(err.message);
  assert.match(err.message, /demo\.cycle\.a@1\.0\.0 → demo\.cycle\.b@1\.0\.0 → demo\.cycle\.a@1\.0\.0/);
  line('✓ 环链路已列出，发布未创建');
}

// ---------- 6. 保留期外回收 → 回退被阻止 ----------
section('6. 超过保留期回收旧片段：回退被跳过，具体链路列出，当前发布保留');
// 用独立应用 billing 与独立三层链演示：r_b1 钉整套 1.0.0；随后三层都更新到 1.1.0 发 r_b2；
// 时钟走到 T0+30d 边界时，createdAt=T0 的 1.0.0 恰好到期，1.1.0（T0+1d）仍保留。
clock.set(T0);
await pkg.publishFragment({
  name: 'bill.edge',
  version: '1.0.0',
  content: { region: 'bill-old', timeoutMs: 1000 },
  refs: [{ name: 'bill.mw', spec: 'latest', mount: 'mw' }],
});
await pkg.publishFragment({
  name: 'bill.mw',
  version: '1.0.0',
  content: { retries: 1 },
  refs: [{ name: 'bill.store', spec: 'latest', mount: 'store' }],
});
await pkg.publishFragment({
  name: 'bill.store',
  version: '1.0.0',
  content: { dsn: 'bill-old-dsn', pool: 2 },
});
const billingDraft = {
  values: { app: 'billing' },
  refs: [{ name: 'bill.edge', spec: 'latest', mount: 'edge' }],
};
const b1 = await pkg.publishPackage({ appId: 'billing', draft: billingDraft });
assert.deepEqual(b1.release.pins.map((p) => p.version), ['1.0.0', '1.0.0', '1.0.0']);

clock.advance(DAY); // T0+1d
await pkg.publishFragment({
  name: 'bill.edge',
  version: '1.1.0',
  content: { region: 'bill-new', timeoutMs: 9000 },
  refs: [{ name: 'bill.mw', spec: 'latest', mount: 'mw' }],
});
await pkg.publishFragment({
  name: 'bill.mw',
  version: '1.1.0',
  content: { retries: 5 },
  refs: [{ name: 'bill.store', spec: 'latest', mount: 'store' }],
});
await pkg.publishFragment({
  name: 'bill.store',
  version: '1.1.0',
  content: { dsn: 'bill-new-dsn', pool: 20 },
});
const b2 = await pkg.publishPackage({ appId: 'billing', draft: billingDraft }); // 整条链钉 1.1.0
assert.deepEqual(b2.release.pins.map((p) => p.version), ['1.1.0', '1.1.0', '1.1.0']);
line(`billing 当前发布 ${b2.releaseId}（钉 1.1.0 链），回退目标 ${b1.releaseId}（钉 1.0.0 链）`);

clock.set(T0 + RETENTION); // 恰好 T0+30d：createdAt=T0 的 1.0.0 到期
const recycled = await pkg.recycleExpired();
line(`回收 ${recycled.recycled.length} 个过保留期版本：${recycled.recycled.map((r) => `${r.name}@${r.version}`).join('、')}`);

const pre = pkg.preflightRollback('billing', { releaseId: b1.releaseId });
line(`回退前检 ok=${pre.ok}，阻断链路：`);
for (const b of pre.blockers) line(`  ${b.chainText}`);
assert.equal(pre.ok, false);
assert.ok(pre.blockers.some((b) => b.code === 'recycled-fragment' && b.name === 'bill.store' && b.version === '1.0.0'));

try {
  await pkg.rollback('billing', { releaseId: b1.releaseId });
  throw new Error('回收后回退应当被阻止');
} catch (err) {
  assert.ok(err instanceof RollbackBlockedError);
  line('');
  line(err.message);
  assert.equal(pkg.state.apps.billing.currentReleaseId, b2.releaseId);
  const current = pkg.readPackage('billing');
  assert.equal(current.releaseId, b2.releaseId);
  assert.equal(current.values.edge.region, 'bill-new');
  assert.equal(current.values.edge.mw.store.dsn, 'bill-new-dsn');
  line('');
  line(`✓ 回退已跳过；billing 当前发布仍为 ${b2.releaseId} 且按 1.1.0 链正常读取：region=${current.values.edge.region}，dsn=${current.values.edge.mw.store.dsn}`);
}

section('全部场景断言通过 ✅');
line(`演示数据目录（工作区内，可删除）：${DATA_DIR}`);
