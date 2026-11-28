import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigDistributor, SourceConflictError } from '../src/index.ts';

const T = 'type-a';

test('新订阅必须回当前内容，即使客户端曾报告相同版本', () => {
  const d = new ConfigDistributor();
  d.upsertResource(T, 'res1', 'v1', 'content-1');
  // 重连时客户端初始版本表报告已有 res1@v1
  const stream = d.connect('c1', { [T]: { res1: 'v1' } });
  d.subscribe('c1', T, ['res1']);
  const out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.equal(out[0].streamId, stream);
  assert.deepEqual(out[0].resources, { res1: { version: 'v1', content: 'content-1' } });
  assert.deepEqual(out[0].removed, []);
});

test('新订阅不存在的资源必须回不存在结果（显式删除项）', () => {
  const d = new ConfigDistributor();
  d.connect('c1');
  d.subscribe('c1', T, ['ghost']);
  const out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].resources, {});
  assert.deepEqual(out[0].removed, ['ghost']);
});

test('差量推送：更新触发新响应，ACK 只应用该响应携带的事实', () => {
  const d = new ConfigDistributor();
  const s = d.connect('c1');
  d.subscribe('c1', T, ['res1']);
  let out = d.takeResponses('c1');
  assert.deepEqual(out[0].removed, ['res1']); // 订阅时尚不存在
  assert.ok(d.ack('c1', s, T, out[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), {});

  d.upsertResource(T, 'res1', 'v1', 'c1-content');
  d.upsertResource(T, 'other', 'v9', 'unsubscribed'); // 未订阅，不推
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].resources, { res1: { version: 'v1', content: 'c1-content' } });
  assert.ok(d.ack('c1', s, T, out[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v1' });
  assert.deepEqual(d.takeResponses('c1'), []); // 无新差量
});

test('等待 ACK 期间期望内容继续变化，ACK 后重新计算差量', () => {
  const d = new ConfigDistributor();
  const s = d.connect('c1');
  d.upsertResource(T, 'res1', 'v1', 'content-v1');
  d.subscribe('c1', T, ['res1']);
  let out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.equal(out[0].resources.res1.version, 'v1');
  const nonce1 = out[0].nonce;

  // 在途期间更新到 v2：不得发新响应（每类型最多一份在途）
  d.upsertResource(T, 'res1', 'v2', 'content-v2');
  assert.deepEqual(d.takeResponses('c1'), []);

  // ACK 只应用 v1 的事实，随后重算差量立即补发 v2
  assert.ok(d.ack('c1', s, T, nonce1));
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.equal(out[0].resources.res1.version, 'v2');
  assert.notEqual(out[0].nonce, nonce1); // nonce 递增
  assert.ok(d.ack('c1', s, T, out[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v2' });
  assert.deepEqual(d.takeResponses('c1'), []);
});

test('NACK 不改变已确认状态，目标未变化时不立即循环重发', () => {
  const d = new ConfigDistributor();
  const s = d.connect('c1');
  d.upsertResource(T, 'res1', 'v1', 'content-v1');
  d.subscribe('c1', T, ['res1']);
  const out1 = d.takeResponses('c1');
  assert.equal(out1.length, 1);

  assert.ok(d.nack('c1', s, T, out1[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), {}); // NACK 不改 acked
  assert.deepEqual(d.takeResponses('c1'), []); // 目标未变，不循环重发

  // 目标变化后才发新响应
  d.upsertResource(T, 'res1', 'v2', 'content-v2');
  const out2 = d.takeResponses('c1');
  assert.equal(out2.length, 1);
  assert.equal(out2[0].resources.res1.version, 'v2');
  assert.ok(d.ack('c1', s, T, out2[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v2' });
});

test('删除后重建：删除通知在途时重建，ACK 删除响应后补发新内容', () => {
  const d = new ConfigDistributor();
  const s = d.connect('c1');
  d.upsertResource(T, 'res1', 'v1', 'content-v1');
  d.subscribe('c1', T, ['res1']);
  let out = d.takeResponses('c1');
  assert.ok(d.ack('c1', s, T, out[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v1' });

  // 删除：产生显式删除通知
  d.deleteResource(T, 'res1');
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].resources, {});
  assert.deepEqual(out[0].removed, ['res1']);
  const delNonce = out[0].nonce;

  // 删除通知在途期间同名重建：不得穿插新响应
  d.upsertResource(T, 'res1', 'v2', 'content-v2');
  assert.deepEqual(d.takeResponses('c1'), []);

  // ACK 删除响应：acked 移除该项，随后重算差量补发 v2
  assert.ok(d.ack('c1', s, T, delNonce));
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].removed, []);
  assert.deepEqual(out[0].resources, { res1: { version: 'v2', content: 'content-v2' } });
  assert.ok(d.ack('c1', s, T, out[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v2' });
});

test('删除在途期间被 NACK：目标未变化不循环重发删除通知', () => {
  const d = new ConfigDistributor();
  const s = d.connect('c1');
  d.upsertResource(T, 'res1', 'v1', 'c');
  d.subscribe('c1', T, ['res1']);
  let out = d.takeResponses('c1');
  d.ack('c1', s, T, out[0].nonce);

  d.deleteResource(T, 'res1');
  out = d.takeResponses('c1');
  assert.deepEqual(out[0].removed, ['res1']);
  assert.ok(d.nack('c1', s, T, out[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v1' }); // NACK 不改 acked
  assert.deepEqual(d.takeResponses('c1'), []); // 不循环重发
});

test('退订后不再推该项；再订阅创建新兴趣代次，旧确认不满足强制回包', () => {
  const d = new ConfigDistributor();
  const s = d.connect('c1');
  d.upsertResource(T, 'res1', 'v1', 'content-v1');
  d.subscribe('c1', T, ['res1']);
  let out = d.takeResponses('c1');
  d.ack('c1', s, T, out[0].nonce);
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v1' });

  d.unsubscribe('c1', T, ['res1']);
  assert.deepEqual(d.subscriptionsOf('c1', T), []);
  d.upsertResource(T, 'res1', 'v2', 'content-v2');
  assert.deepEqual(d.takeResponses('c1'), []); // 退订后不再推

  // 再订阅：新代次强制回包当前内容（v2）
  d.subscribe('c1', T, ['res1']);
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.equal(out[0].resources.res1.version, 'v2');
  d.ack('c1', s, T, out[0].nonce);

  // 再退订、再订阅：即使 acked 已是最新，也必须强制回包
  d.unsubscribe('c1', T, ['res1']);
  d.subscribe('c1', T, ['res1']);
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].resources, { res1: { version: 'v2', content: 'content-v2' } });
});

test('重连用初始版本表重建基线，不沿用旧流未确认推断；旧流 NACK 迟到被忽略', () => {
  const d = new ConfigDistributor();
  const s1 = d.connect('c1');
  d.upsertResource(T, 'res1', 'v1', 'content-v1');
  d.subscribe('c1', T, ['res1']);
  const out1 = d.takeResponses('c1');
  const staleNonce = out1[0].nonce; // 旧流在途响应，未确认

  // 重连：初始版本表为空（客户端实际什么都没应用）
  const s2 = d.connect('c1', {});
  assert.notEqual(s2, s1);
  assert.deepEqual(d.confirmedState('c1', T), {}); // 不沿用旧流未确认推断

  // 旧流 NACK 迟到：被忽略，不改变任何状态
  assert.equal(d.nack('c1', s1, T, staleNonce), false);
  assert.equal(d.ack('c1', s1, T, staleNonce), false);
  assert.deepEqual(d.takeResponses('c1'), []);

  // 新流重新订阅：强制回包当前内容
  d.subscribe('c1', T, ['res1']);
  const out2 = d.takeResponses('c1');
  assert.equal(out2.length, 1);
  assert.equal(out2[0].streamId, s2);
  assert.equal(out2[0].resources.res1.version, 'v1');
  assert.ok(d.ack('c1', s2, T, out2[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v1' });
});

test('重连初始版本表作为基线参与后续差量', () => {
  const d = new ConfigDistributor();
  d.upsertResource(T, 'res1', 'v1', 'content-v1');
  // 客户端报告已有 res1@v1
  const s = d.connect('c1', { [T]: { res1: 'v1' } });
  d.subscribe('c1', T, ['res1']);
  let out = d.takeResponses('c1');
  assert.equal(out.length, 1); // 订阅仍强制回包
  d.ack('c1', s, T, out[0].nonce);

  // 基线为 v1，更新到 v2 只推差量
  d.upsertResource(T, 'res1', 'v2', 'content-v2');
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.equal(out[0].resources.res1.version, 'v2');
});

test('同名同版本不同内容报来源冲突；同内容幂等', () => {
  const d = new ConfigDistributor();
  d.upsertResource(T, 'res1', 'v1', 'content-a');
  assert.throws(() => d.upsertResource(T, 'res1', 'v1', 'content-b'), SourceConflictError);
  // 幂等空操作：不触发任何推送
  d.connect('c1');
  d.subscribe('c1', T, ['res1']);
  d.takeResponses('c1');
  d.upsertResource(T, 'res1', 'v1', 'content-a');
  assert.deepEqual(d.takeResponses('c1'), []);
});

test('ACK/NACK 只定位到具体响应：错误 nonce 或未知客户端被忽略', () => {
  const d = new ConfigDistributor();
  const s = d.connect('c1');
  d.upsertResource(T, 'res1', 'v1', 'c');
  d.subscribe('c1', T, ['res1']);
  const out = d.takeResponses('c1');
  const nonce = out[0].nonce;

  assert.equal(d.ack('c1', s, T, 'bogus-nonce'), false);
  assert.equal(d.nack('c1', s, T, 'bogus-nonce'), false);
  assert.equal(d.ack('nobody', s, T, nonce), false);
  assert.equal(d.ack('c1', s + 99, T, nonce), false);
  assert.equal(d.inflightNonce('c1', T), nonce); // 在途响应未被误清

  assert.ok(d.ack('c1', s, T, nonce));
  assert.equal(d.inflightNonce('c1', T), null);
});

test('每个资源类型独立持有一份在途响应', () => {
  const d = new ConfigDistributor();
  const s = d.connect('c1');
  d.upsertResource('type-a', 'r1', 'v1', 'a1');
  d.upsertResource('type-b', 'r2', 'v1', 'b1');
  d.subscribe('c1', 'type-a', ['r1']);
  d.subscribe('c1', 'type-b', ['r2']);
  const out = d.takeResponses('c1');
  assert.equal(out.length, 2);
  const byType = Object.fromEntries(out.map((r) => [r.type, r]));
  // type-a 的在途不影响 type-b 的确认
  assert.ok(d.ack('c1', s, 'type-b', byType['type-b'].nonce));
  assert.deepEqual(d.confirmedState('c1', 'type-b'), { r2: 'v1' });
  assert.deepEqual(d.confirmedState('c1', 'type-a'), {});
  assert.notEqual(d.inflightNonce('c1', 'type-a'), null);
});

test('交错场景：删除重建 + 等待中更新 + 旧流迟到 NACK 全链路', () => {
  const d = new ConfigDistributor();
  const s1 = d.connect('c1');
  d.upsertResource(T, 'res1', 'v1', 'c-v1');
  d.upsertResource(T, 'res2', 'v1', 'r2-v1');
  d.subscribe('c1', T, ['res1', 'res2']);
  let out = d.takeResponses('c1');
  assert.ok(d.ack('c1', s1, T, out[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v1', res2: 'v1' });

  // 删除 res1（在途），期间 res2 更新、res1 重建
  d.deleteResource(T, 'res1');
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].removed, ['res1']);
  const delNonce = out[0].nonce;

  d.upsertResource(T, 'res2', 'v2', 'r2-v2'); // 等待 ACK 时再更新
  d.upsertResource(T, 'res1', 'v2', 'c-v2'); // 删除后重建
  assert.deepEqual(d.takeResponses('c1'), []); // 在途期间不发

  // 旧流迟到的 NACK（伪造旧 streamId）被忽略
  assert.equal(d.nack('c1', s1 + 100, T, delNonce), false);

  // ACK 删除响应：只应用删除事实，随后重算差量
  assert.ok(d.ack('c1', s1, T, delNonce));
  assert.deepEqual(d.confirmedState('c1', T), { res2: 'v1' });
  out = d.takeResponses('c1');
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].removed, []);
  assert.deepEqual(out[0].resources, {
    res1: { version: 'v2', content: 'c-v2' },
    res2: { version: 'v2', content: 'r2-v2' },
  });
  assert.ok(d.ack('c1', s1, T, out[0].nonce));
  assert.deepEqual(d.confirmedState('c1', T), { res1: 'v2', res2: 'v2' });
  assert.deepEqual(d.takeResponses('c1'), []);
});
