import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHealthRouter,
  type Credential,
  type Outcome,
} from '../src/index.ts';

/**
 * 按「节点 × RPC 方法」维护健康的端到端叙事场景：
 * 1. 写方法进入隔离后，同节点读方法仍然健康、继续承接正常流量；
 * 2. 读、写两种方法先后进入待探测（probing）状态，在端点只剩一个探测名额时争抢；
 * 3. 替换节点（代次 +1）后补送旧代次凭证的结果——只进入诊断，
 *    当前代次的探测名额与健康阶段完全按当前凭证推进。
 *
 * 策略：单节点、端点探测并发 1（读写共享唯一名额）、成功阈值 2。
 */
test('按节点×方法维护：读流量不中断、读写争抢端点唯一名额、换节点后旧代次结果只进诊断', () => {
  const READ = 'read';
  const WRITE = 'write';
  let now = 0;
  const router = createHealthRouter({
    clock: () => now,
    policy: {
      windowMs: 1000,
      consecutiveFailureThreshold: 2,
      maxIsolations: 4,
      baseIsolationMs: 100,
      isolationBackoffFactor: 2,
      maxIsolationMs: 10_000,
      probe: { concurrency: 1, successThreshold: 2, roundMs: 200 },
    },
    services: {
      svc: {
        regionPriority: ['east'],
        nodes: [{ id: 'a', region: 'east', generation: 1 }],
      },
    },
  });

  const at = (t: number) => {
    now = t;
  };
  const nodeView = () => {
    const n = router.inspect('svc').nodes[0];
    assert.ok(n, 'node a missing');
    return n;
  };
  const methodView = (method: string) => {
    const m = nodeView().methods.find((x) => x.method === method);
    assert.ok(m, `method ${method} missing`);
    return m;
  };
  const route = (method: string) => {
    const r = router.inspect('svc').methodRoutes.find((x) => x.method === method);
    assert.ok(r, `route ${method} missing`);
    return r;
  };
  const traffic = (method: string, outcome: Outcome): Credential => {
    const r = router.acquire('svc', { method });
    if (r.status !== 'ok') assert.fail(`expected traffic credential, got ${r.status}`);
    router.report(r.credential, outcome);
    return r.credential;
  };

  // ---- t=0：写方法连续两次远端错误 → write 隔离（第 1 轮，至 t=100）----
  at(0);
  // 先领取一张代次 1 的 write 凭证并保留在途，供节点替换后验证迟到结果
  const staleWriteAcquire = router.acquire('svc', { method: WRITE });
  if (staleWriteAcquire.status !== 'ok') assert.fail('expected pre-isolation write credential');
  const staleWrite = staleWriteAcquire.credential;
  assert.equal(staleWrite.generation, 1);
  traffic(WRITE, 'remote-error');
  traffic(WRITE, 'remote-error');
  assert.equal(methodView(WRITE).state, 'isolated');
  assert.deepEqual(methodView(WRITE).isolation, { round: 1, until: 100 });

  // ---- 写隔离期间，读方法仍然健康并继续走正常流量，选路始终命中 a ----
  at(10);
  for (let i = 0; i < 3; i++) {
    const r = router.acquire('svc', { method: READ });
    if (r.status !== 'ok') assert.fail('read traffic must stay available while write is isolated');
    assert.equal(r.credential.nodeId, 'a');
    assert.equal(r.credential.method, READ);
    router.report(r.credential, 'success');
  }
  assert.equal(methodView(READ).state, 'healthy');
  assert.equal(methodView(READ).validSamples, 3);
  assert.equal(methodView(READ).remoteErrors, 0);
  // write 视角已无健康候选（单节点且 write 被隔离），read 视角候选仍是 a
  assert.deepEqual(route(READ).candidates, ['a']);
  assert.deepEqual(route(WRITE).candidates, []);
  assert.equal(router.acquire('svc', { method: WRITE }).status, 'unavailable');

  // ---- t=100：write 隔离到期 → 进入待探测（probing），抢到端点唯一名额 ----
  at(100);
  router.tick();
  assert.equal(methodView(WRITE).state, 'probing');
  const w1 = router.acquireProbe('svc', { method: WRITE });
  if (w1.status !== 'ok') assert.fail('write should get the only endpoint probe slot');
  assert.equal(w1.credential.method, WRITE);
  assert.equal(nodeView().probeInFlight, 1);
  assert.equal(nodeView().probeCapacity, 1);

  // ---- t=110：read 随后也进入待探测，但端点名额被 write 占着，只能等待 ----
  at(110);
  traffic(READ, 'remote-error');
  traffic(READ, 'remote-error'); // read 连续失败 → 隔离至 210
  assert.equal(methodView(READ).state, 'isolated');
  at(210);
  router.tick(); // read 隔离到期 → 进入待探测，与 write 并存于同一端点
  assert.equal(methodView(READ).state, 'probing');
  assert.equal(methodView(WRITE).state, 'probing');
  // 唯一名额仍被 write 的在途探测占用：read（以及任何方法）都抢不到
  assert.equal(router.acquireProbe('svc').status, 'none');
  assert.equal(router.acquireProbe('svc', { method: READ }).status, 'none');
  assert.equal(nodeView().probeInFlight, 1);
  const writeRound = methodView(WRITE).probe;
  assert.ok(writeRound);
  assert.equal(writeRound.issued, 1);

  // ---- write 探测成功释放名额，read 立即抢到端点唯一名额（争抢按节点ID+方法名稳定排序）----
  at(220);
  router.report(w1.credential, 'success'); // write 1/2，仍在探测，名额释放
  assert.equal(nodeView().probeInFlight, 0);
  const r1 = router.acquireProbe('svc'); // 不指定方法：read < write，read 先得
  if (r1.status !== 'ok') assert.fail('read should win the freed endpoint slot');
  assert.equal(r1.credential.method, READ);
  assert.equal(nodeView().probeInFlight, 1);
  assert.equal(router.acquireProbe('svc').status, 'none'); // 名额再次占满
  // r1 保持在途不结算，用于替换节点后验证旧代次探测凭证的迟到结果

  // ---- t=230：两张旧代次在途凭证（read 探测 r1、write 流量 staleWrite）均未结算 ----
  at(230);
  // write 仍停留在探测轮（1/2 成功），read 在途占用唯一名额
  assert.equal(methodView(WRITE).state, 'probing');
  assert.equal(methodView(READ).state, 'probing');

  // ---- t=240：替换节点（同 ID，代次 1 → 2），两张在途凭证均未结算 ----
  const staleRead = r1.credential; // 代次 1 的 read 探测凭证（在途）
  at(240);
  router.setNodes('svc', [{ id: 'a', region: 'east', generation: 2 }]);

  // 新代次节点：全新健康状态，端点名额清零，方法阶段继承节点代次阶段 1
  const replaced = nodeView();
  assert.equal(replaced.generation, 2);
  assert.equal(replaced.probeInFlight, 0);
  for (const m of replaced.methods) {
    assert.equal(m.state, 'healthy');
    assert.equal(m.phase, 1);
    assert.equal(m.validSamples, 0);
    assert.equal(m.probe, null);
  }

  // ---- 补送旧代次的两张凭证结果：都只进诊断（stale-generation），不影响当前代次 ----
  router.report(staleRead, 'success');
  router.report(staleWrite, 'remote-error');
  assert.equal(router.diagnostics().length, 2);
  assert.deepEqual(
    router.diagnostics().map((d) => [d.nodeId, d.method, d.outcome, d.reason]),
    [
      ['a', READ, 'success', 'stale-generation'],
      ['a', WRITE, 'remote-error', 'stale-generation'],
    ],
  );
  // 当前代次采样完全干净：迟到结果不会注册方法条目，也不占用端点名额
  const afterDiag = nodeView();
  assert.deepEqual(afterDiag.methods.map((m) => m.method), ['default']);
  assert.equal(afterDiag.probeInFlight, 0);

  // ---- 当前代次按当前凭证推进：write 重新失败 → 隔离 → 探测，名额与阶段独立前进 ----
  at(250);
  traffic(WRITE, 'remote-error');
  traffic(WRITE, 'remote-error');
  assert.equal(methodView(WRITE).state, 'isolated');
  assert.equal(methodView(WRITE).phase, 2); // 节点阶段 1 → 隔离阶段 2
  at(350);
  router.tick();
  assert.equal(methodView(WRITE).state, 'probing');
  const cur1 = router.acquireProbe('svc', { method: WRITE });
  if (cur1.status !== 'ok') assert.fail('current generation should get a fresh probe slot');
  assert.equal(cur1.credential.generation, 2);
  assert.equal(cur1.credential.phase, 3);
  assert.equal(nodeView().probeInFlight, 1);
  router.report(cur1.credential, 'success');
  assert.equal(methodView(WRITE).probe?.successes, 1);
  const cur2 = router.acquireProbe('svc', { method: WRITE });
  if (cur2.status !== 'ok') assert.fail('second current-generation probe expected');
  router.report(cur2.credential, 'success');
  assert.equal(methodView(WRITE).state, 'healthy');
  assert.equal(methodView(WRITE).phase, 4);
  assert.equal(nodeView().probeInFlight, 0);
  // 诊断记录数量没有再增加：当前代次结果全部正常结算
  assert.equal(router.diagnostics().length, 2);

  // ---- 事件轨迹全部带方法维度，且探测发放都发生在正确的方法上 ----
  const issued = router
    .events()
    .filter((e) => e.type === 'probe-issued')
    .map((e) => [e.nodeId, e.method, e.attemptId]);
  for (const [, method] of issued) {
    assert.ok(method === READ || method === WRITE);
  }
  // 代次 1 的两方法在恢复前就被节点替换截断；只有代次 2 的 write 完成恢复
  const recovered = router
    .events()
    .filter((e) => e.type === 'recovered')
    .map((e) => [e.nodeId, e.method]);
  assert.deepEqual(recovered, [['a', WRITE]]);

  // ---- 最终：两个方法在当前代次都健康，读流量在写隔离期间从未中断 ----
  const finalRead = router.acquire('svc', { method: READ });
  if (finalRead.status !== 'ok') assert.fail('read should be routable on the new generation');
  assert.equal(finalRead.credential.generation, 2);
  router.report(finalRead.credential, 'success');
  assert.deepEqual(route(READ).candidates, ['a']);
  assert.deepEqual(route(WRITE).candidates, ['a']);
});
