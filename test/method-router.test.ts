import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHealthRouter,
  DEFAULT_METHOD,
  type Credential,
  type HealthRouter,
  type NodeSpec,
  type ProbePolicy,
  type RouterPolicy,
} from '../src/index.ts';

const READ = 'read';
const WRITE = 'write';

const BASE_POLICY: RouterPolicy = {
  windowMs: 1000,
  consecutiveFailureThreshold: 2,
  maxIsolations: 4,
  baseIsolationMs: 100,
  isolationBackoffFactor: 2,
  maxIsolationMs: 10_000,
  probe: { concurrency: 1, successThreshold: 2, roundMs: 200 },
};

const A: NodeSpec = { id: 'a', region: 'east', generation: 1 };
const B: NodeSpec = { id: 'b', region: 'west', generation: 1 };

type PolicyOverrides = Partial<Omit<RouterPolicy, 'probe'>> & { probe?: Partial<ProbePolicy> };

function setup(overrides: PolicyOverrides = {}, nodes: NodeSpec[] = [A, B]) {
  let now = 0;
  const policy: RouterPolicy = {
    ...BASE_POLICY,
    ...overrides,
    probe: { ...BASE_POLICY.probe, ...(overrides.probe ?? {}) },
  };
  const router = createHealthRouter({
    clock: () => now,
    policy,
    services: { svc: { regionPriority: ['east', 'west'], nodes } },
  });
  return {
    router,
    setNow(t: number) {
      now = t;
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

type Ctx = ReturnType<typeof setup>;

function acquireOk(
  router: HealthRouter,
  method: string = DEFAULT_METHOD,
  opts: { allowDegraded?: boolean } = {},
): Credential {
  const r = router.acquire('svc', { allowDegraded: opts.allowDegraded, method });
  if (r.status !== 'ok') assert.fail(`expected credential, got ${r.status}`);
  return r.credential;
}

function probeOk(router: HealthRouter, method?: string): Credential {
  const r = router.acquireProbe('svc', method === undefined ? {} : { method });
  if (r.status !== 'ok') assert.fail('expected probe slot');
  return r.credential;
}

function methodView(router: HealthRouter, nodeId: string, method: string) {
  const node = router.inspect('svc').nodes.find((x) => x.id === nodeId);
  assert.ok(node, `node ${nodeId} missing`);
  const m = node.methods.find((x) => x.method === method);
  assert.ok(m, `method ${method} missing on node ${nodeId}`);
  return m;
}

function route(router: HealthRouter, method: string) {
  const r = router.inspect('svc').methodRoutes.find((x) => x.method === method);
  assert.ok(r, `route for method ${method} missing`);
  return r;
}

/** 让指定节点的指定方法连续失败进入隔离，再推进到隔离结束进入探测态 */
function toProbing(ctx: Ctx, nodeId: string, method: string): void {
  for (let i = 0; i < BASE_POLICY.consecutiveFailureThreshold; i++) {
    const cred = acquireOk(ctx.router, method);
    assert.equal(cred.nodeId, nodeId);
    assert.equal(cred.method, method);
    ctx.router.report(cred, 'remote-error');
  }
  ctx.advance(BASE_POLICY.baseIsolationMs);
  ctx.router.tick();
  assert.equal(methodView(ctx.router, nodeId, method).state, 'probing');
}

test('写方法隔离后同节点读方法仍然健康，继续承接正常流量', () => {
  const { router } = setup();
  // write 在 a 上连续两次远端错误 → write 隔离
  router.report(acquireOk(router, WRITE), 'remote-error');
  router.report(acquireOk(router, WRITE), 'remote-error');
  assert.equal(methodView(router, 'a', WRITE).state, 'isolated');
  // read 首次选路时惰性注册：read 视角不受 write 隔离影响，a 仍是首选健康候选
  const readCred = acquireOk(router, READ);
  assert.equal(readCred.nodeId, 'a');
  assert.equal(readCred.method, READ);
  assert.deepEqual(route(router, READ).candidates, ['a', 'b']);
  assert.deepEqual(route(router, WRITE).candidates, ['b']);
  router.report(readCred, 'success');
  assert.equal(methodView(router, 'a', READ).state, 'healthy');
  // write 视角的普通选路故障转移到 b
  assert.equal(acquireOk(router, WRITE).nodeId, 'b');
  // 快照同时暴露两个方法各自的状态与端点共享名额
  const node = router.inspect('svc').nodes.find((n) => n.id === 'a')!;
  assert.equal(node.probeCapacity, 1);
  assert.equal(node.probeInFlight, 0);
  assert.deepEqual(
    node.methods.map((m) => [m.method, m.state]),
    [
      ['default', 'healthy'],
      [READ, 'healthy'],
      [WRITE, 'isolated'],
    ],
  );
});

test('采样、连续失败与取消计数按方法独立维护', () => {
  const ctx = setup({ consecutiveFailureThreshold: 99 });
  const { router } = ctx;
  router.report(acquireOk(router, READ), 'success');
  router.report(acquireOk(router, READ), 'remote-error');
  router.report(acquireOk(router, WRITE), 'remote-error');
  router.report(acquireOk(router, WRITE), 'cancelled');

  const read = methodView(router, 'a', READ);
  const write = methodView(router, 'a', WRITE);
  assert.equal(read.validSamples, 2);
  assert.equal(read.remoteErrors, 1);
  assert.equal(read.cancels, 0);
  assert.equal(write.validSamples, 1);
  assert.equal(write.remoteErrors, 1);
  assert.equal(write.cancels, 1);
  // 成功只重置所属方法的连续计数
  router.report(acquireOk(router, READ), 'success');
  assert.equal(methodView(router, 'a', READ).consecutiveFailures, 0);
  assert.equal(methodView(router, 'a', WRITE).consecutiveFailures, 1);

  // 滑动窗口也按方法淘汰
  ctx.setNow(1101);
  assert.equal(methodView(router, 'a', READ).validSamples, 0);
  assert.equal(methodView(router, 'a', WRITE).validSamples, 0);
});

test('同一端点各方法共享探测名额：只剩一个名额时读写方法争抢', () => {
  // 端点并发上限 2：先让 write 占 1 个，read 进入探测后只能抢到最后 1 个
  const ctx = setup({ probe: { concurrency: 2, successThreshold: 3, roundMs: 200 } }, [A]);
  toProbing(ctx, 'a', WRITE);
  const w1 = probeOk(ctx.router, WRITE); // write 占用 1 个端点名额
  assert.equal(ctx.router.inspect('svc').nodes[0].probeInFlight, 1);

  toProbing(ctx, 'a', READ);
  // read 抢到仅剩的 1 个名额
  const r1 = probeOk(ctx.router);
  assert.equal(r1.method, READ);
  assert.equal(ctx.router.inspect('svc').nodes[0].probeInFlight, 2);
  // 端点名额已满：两个方法都拿不到新探测
  assert.equal(ctx.router.acquireProbe('svc').status, 'none');
  assert.equal(ctx.router.acquireProbe('svc', { method: WRITE }).status, 'none');
  assert.equal(ctx.router.acquireProbe('svc', { method: READ }).status, 'none');

  // read 完成释放名额后，write 才能补充
  ctx.router.report(r1, 'success');
  const w2 = probeOk(ctx.router, WRITE);
  assert.equal(w2.method, WRITE);
  assert.equal(ctx.router.acquireProbe('svc').status, 'none');
  ctx.router.report(w1, 'cancelled'); // 取消归还端点名额
  const r2 = probeOk(ctx.router, READ);
  assert.equal(r2.method, READ);
  ctx.router.report(w2, 'success');
});

test('端点并发为 1 时两方法先后进入探测，按节点ID+方法名稳定排序发放', () => {
  const ctx = setup({ consecutiveFailureThreshold: 1 }, [A]);
  const { router } = ctx;
  router.report(acquireOk(router, WRITE), 'remote-error'); // write 先隔离
  ctx.advance(100);
  router.tick(); // write 先进入探测
  const w = probeOk(router);
  assert.equal(w.method, WRITE);
  assert.equal(router.acquireProbe('svc').status, 'none'); // 唯一名额被 write 占用

  router.report(acquireOk(router, READ), 'remote-error'); // read 隔离至 200
  ctx.setNow(200);
  router.tick(); // read 随后进入探测，但名额仍被 write 占着
  assert.equal(methodView(router, 'a', READ).state, 'probing');
  assert.equal(router.acquireProbe('svc').status, 'none');

  // write 成功释放名额（阈值 2，仍在探测），read 立即抢到
  router.report(w, 'success');
  const r = probeOk(router);
  assert.equal(r.method, READ); // read < write，方法名排序
  assert.equal(router.acquireProbe('svc').status, 'none');
});

test('取消/本地超时的探测归还端点名额，同端点其它方法可以补充', () => {
  const ctx = setup({}, [A]);
  toProbing(ctx, 'a', READ);
  toProbing(ctx, 'a', WRITE);
  const r1 = probeOk(ctx.router, READ);
  assert.equal(ctx.router.acquireProbe('svc').status, 'none');
  ctx.router.report(r1, 'cancelled');
  // 名额归还给端点，write 可补充
  const w1 = probeOk(ctx.router, WRITE);
  assert.equal(w1.method, WRITE);
  const returned = ctx.router
    .events()
    .filter((e) => e.type === 'probe-slot-returned');
  assert.equal(returned.length, 1);
  assert.deepEqual(
    returned.map((e) => [e.nodeId, e.method]),
    [['a', READ]],
  );
  // 本地超时同样归还
  ctx.router.report(w1, 'local-timeout');
  assert.equal(probeOk(ctx.router).method, READ);
});

test('acquireProbe 可按方法过滤，未知方法或无探测轮返回 none', () => {
  const ctx = setup({}, [A]);
  toProbing(ctx, 'a', READ);
  toProbing(ctx, 'a', WRITE);
  // 尽管 read 按方法名排在前面，指定 write 时只发 write
  assert.equal(probeOk(ctx.router, WRITE).method, WRITE);
  assert.equal(ctx.router.acquireProbe('svc', { method: 'missing' }).status, 'none');
});

test('探测结果按凭证所属方法结算：write 失败不影响 read 的探测轮', () => {
  const ctx = setup({ probe: { concurrency: 2, successThreshold: 2, roundMs: 200 } }, [A]);
  toProbing(ctx, 'a', READ);
  toProbing(ctx, 'a', WRITE);
  const r1 = probeOk(ctx.router, READ);
  const w1 = probeOk(ctx.router, WRITE);
  // write 探测失败 → 只重新隔离 write
  ctx.router.report(w1, 'remote-error');
  assert.equal(methodView(ctx.router, 'a', WRITE).state, 'isolated');
  assert.equal(methodView(ctx.router, 'a', READ).state, 'probing');
  // read 自己的成功照常累计
  ctx.router.report(r1, 'success');
  assert.equal(methodView(ctx.router, 'a', READ).probe?.successes, 1);
  const r2 = probeOk(ctx.router, READ);
  ctx.router.report(r2, 'success');
  assert.equal(methodView(ctx.router, 'a', READ).state, 'healthy');
  assert.equal(methodView(ctx.router, 'a', WRITE).state, 'isolated');
  // 事件均带方法维度
  const reIso = ctx.router.events().filter((e) => e.type === 're-isolated');
  assert.deepEqual(reIso.map((e) => [e.nodeId, e.method, e.reason]), [
    ['a', WRITE, 'probe-failure'],
  ]);
});

test('隔离名额跨节点跨方法计数，释放后按错误率、节点ID、方法名补入待隔离方法', () => {
  const ctx = setup(
    { maxIsolations: 1, consecutiveFailureThreshold: 1 },
    [A, B],
  );
  const router = ctx.router;
  router.report(acquireOk(router, WRITE), 'remote-error'); // a#write 隔离，占满名额
  assert.equal(methodView(router, 'a', WRITE).state, 'isolated');
  router.report(acquireOk(router, READ), 'remote-error'); // a#read → 待隔离
  router.report(acquireOk(router, WRITE), 'remote-error'); // b#write → 待隔离
  assert.equal(methodView(router, 'a', READ).state, 'pending');
  assert.equal(methodView(router, 'b', WRITE).state, 'pending');
  assert.equal(router.inspect('svc').isolatedCount, 1);

  // a#write 探测恢复 → 释放名额；两个待隔离方法评分相同 → 节点ID 小→大（a 优先）
  ctx.advance(100);
  router.tick();
  router.report(probeOk(router, WRITE), 'success');
  router.report(probeOk(router, WRITE), 'success');
  assert.equal(methodView(router, 'a', WRITE).state, 'healthy');
  assert.equal(methodView(router, 'a', READ).state, 'isolated');
  assert.equal(methodView(router, 'b', WRITE).state, 'pending');

  // 同节点两个方法平分时按方法名补入
  const ctx3 = setup({ maxIsolations: 1, consecutiveFailureThreshold: 1 }, [A]);
  const r3 = ctx3.router;
  r3.report(acquireOk(r3, WRITE), 'remote-error'); // a#write 占名额
  r3.report(acquireOk(r3, READ), 'remote-error'); // a#read 待隔离
  ctx3.advance(100);
  r3.tick();
  r3.report(probeOk(r3, WRITE), 'success');
  r3.report(probeOk(r3, WRITE), 'success');
  assert.equal(methodView(r3, 'a', READ).state, 'isolated');
});

test('方法维度的降级选路只在该方法的待隔离节点中进行', () => {
  const ctx = setup({ maxIsolations: 0, consecutiveFailureThreshold: 1 }, [A, B]);
  const { router } = ctx;
  router.report(acquireOk(router, WRITE), 'remote-error'); // a#write 待隔离
  // read 视角全部健康，不受 write 待隔离影响
  assert.equal(acquireOk(router, READ).nodeId, 'a');
  // write 视角普通选路避开待隔离的 a，故障转移到 b
  assert.equal(acquireOk(router, WRITE).nodeId, 'b');
  // b 的 write 也进入待隔离后，普通选路暂不可用，显式降级才按节点ID回到 a
  router.report(acquireOk(router, WRITE), 'remote-error');
  assert.equal(methodView(router, 'b', WRITE).state, 'pending');
  assert.equal(router.acquire('svc', { method: WRITE }).status, 'unavailable');
  const degraded = acquireOk(router, WRITE, { allowDegraded: true });
  assert.equal(degraded.nodeId, 'a');
  assert.equal(degraded.degraded, true);
  assert.deepEqual(route(router, WRITE).degraded, ['a', 'b']);
  assert.deepEqual(route(router, READ).degraded, []);
  // read 视角始终有健康候选，无需降级
  assert.equal(acquireOk(router, READ).nodeId, 'a');
});

test('替换节点后旧代次结果只进诊断，当前代次名额与阶段按当前凭证推进', () => {
  const ctx = setup({ consecutiveFailureThreshold: 1 }, [A]);
  const { router } = ctx;
  // 当前代次 1：read / write 各领取一张真实凭证但不结算，模拟替换后的迟到回报
  const staleRead = acquireOk(router, READ);
  const staleWrite = acquireOk(router, WRITE);
  assert.equal(staleRead.generation, 1);
  // 替换为同 ID 的新一代次节点：只预置默认方法，其它方法在下次选路时惰性注册
  router.setNodes('svc', [{ id: 'a', region: 'east', generation: 2 }]);
  const node = router.inspect('svc').nodes[0];
  assert.equal(node.generation, 2);
  assert.equal(node.probeInFlight, 0);
  assert.deepEqual(
    node.methods.map((m) => [m.method, m.state, m.phase]),
    [['default', 'healthy', 1]],
  );

  // 旧代次凭证的迟到结果只进诊断，不污染新代次采样，也不会注册方法条目
  router.report(staleRead, 'success');
  assert.deepEqual(
    router.diagnostics().map((d) => [d.nodeId, d.method, d.reason]),
    [['a', READ, 'stale-generation']],
  );

  // 当前代次：read 重新选路时惰性注册，初始阶段继承节点阶段 1
  const readFresh = acquireOk(router, READ);
  assert.equal(readFresh.generation, 2);
  assert.equal(readFresh.phase, 1);
  router.report(readFresh, 'success');
  assert.equal(methodView(router, 'a', READ).validSamples, 1);

  // 当前代次：write 失败 → 隔离 → 探测，名额与阶段按当前凭证推进
  router.report(acquireOk(router, WRITE), 'remote-error');
  assert.equal(methodView(router, 'a', WRITE).state, 'isolated');
  assert.equal(methodView(router, 'a', WRITE).phase, 2);
  ctx.advance(100);
  router.tick();
  assert.equal(methodView(router, 'a', WRITE).state, 'probing');
  const cur1 = probeOk(router, WRITE);
  assert.equal(cur1.generation, 2);
  assert.equal(cur1.phase, 3);
  // 探测进行中补送旧代次 write 的迟到结果：仍然只进诊断，
  // 当前代次的探测名额（在途数）与健康阶段（成功数）完全不受影响
  router.report(staleWrite, 'success');
  assert.equal(router.diagnostics().length, 2);
  assert.deepEqual(
    router.diagnostics()[1] &&
      [router.diagnostics()[1].nodeId, router.diagnostics()[1].method, router.diagnostics()[1].reason],
    ['a', WRITE, 'stale-generation'],
  );
  assert.equal(methodView(router, 'a', WRITE).probe?.inFlight, 1);
  assert.equal(methodView(router, 'a', WRITE).probe?.successes, 0);
  assert.equal(router.inspect('svc').nodes[0].probeInFlight, 1);
  // 当前凭证正常结算 → 恢复
  router.report(cur1, 'success');
  const cur2 = probeOk(router, WRITE);
  router.report(cur2, 'success');
  assert.equal(methodView(router, 'a', WRITE).state, 'healthy');
  assert.equal(methodView(router, 'a', WRITE).phase, 4);
  assert.equal(router.inspect('svc').nodes[0].probeInFlight, 0);
});

test('不传方法时沿用默认方法，旧用法的快照与事件形状保持不变', () => {
  const { router } = setup();
  const cred = router.acquire('svc');
  if (cred.status !== 'ok') assert.fail('expected credential');
  assert.equal(cred.credential.method, DEFAULT_METHOD);
  router.report(cred.credential, 'remote-error');
  router.report(acquireOk(router), 'remote-error');
  const node = router.inspect('svc').nodes.find((n) => n.id === 'a')!;
  // 顶层镜像即默认方法
  assert.equal(node.state, 'isolated');
  assert.equal(node.methods.find((m) => m.method === DEFAULT_METHOD)!.state, 'isolated');
  assert.deepEqual(router.inspect('svc').candidates, ['b']);
  assert.equal(router.events()[0].method, DEFAULT_METHOD);
});
