/**
 * 演示：按「节点 × RPC 方法」维护健康——
 * 写方法隔离期间读方法继续承接流量 → 读写方法先后进入待探测并争抢端点唯一名额
 * → 各自受控探测恢复。
 * 运行：npm start
 */
import { createHealthRouter, type Credential, type Outcome } from './index.ts';

const READ = 'read';
const WRITE = 'write';

let now = 0;
const router = createHealthRouter({
  clock: () => now,
  policy: {
    windowMs: 5_000,
    consecutiveFailureThreshold: 2,
    maxIsolations: 4,
    baseIsolationMs: 1_000,
    isolationBackoffFactor: 2,
    maxIsolationMs: 10_000,
    // 端点探测并发 1：同节点 read / write 共享唯一名额；探测轮给足时间避免截止干扰
    probe: { concurrency: 1, successThreshold: 2, roundMs: 5_000 },
  },
  services: {
    svc: {
      regionPriority: ['east', 'west'],
      nodes: [
        { id: 'a', region: 'east', generation: 1 },
        { id: 'b', region: 'east', generation: 1 },
      ],
    },
  },
});

function attempt(method: string, outcome: Outcome): void {
  const r = router.acquire('svc', { method });
  if (r.status !== 'ok') {
    console.log(`t=${now}  ${method.padEnd(5)} acquire -> 暂不可用`);
    return;
  }
  console.log(
    `t=${now}  ${method.padEnd(5)} acquire -> ${r.credential.nodeId}，报告 ${outcome}`,
  );
  router.report(r.credential, outcome);
}

function probe(method?: string): Credential | undefined {
  const r = router.acquireProbe('svc', method === undefined ? {} : { method });
  if (r.status !== 'ok') {
    console.log(`t=${now}  probe  -> 端点名额已满或无待探测方法`);
    return undefined;
  }
  console.log(`t=${now}  probe  -> ${r.credential.nodeId}#${r.credential.method}（在途）`);
  return r.credential;
}

function settle(cred: Credential | undefined, outcome: Outcome): void {
  if (!cred) return;
  console.log(`t=${now}  report -> ${cred.nodeId}#${cred.method} ${outcome}`);
  router.report(cred, outcome);
}

const stateOf = (nodeId: string, method: string) =>
  router
    .inspect('svc')
    .nodes.find((n) => n.id === nodeId)!
    .methods.find((m) => m.method === method)?.state ?? 'unregistered';

// 预热：各方法首次选路时惰性注册（凭证正常结算为成功）
for (const method of [READ, WRITE]) {
  const warm = router.acquire('svc', { method });
  if (warm.status === 'ok') router.report(warm.credential, 'success');
}
console.log('--- 初始 read 候选:', router.inspect('svc').methodRoutes.find((r) => r.method === READ)?.candidates);

// ---- t=0：write 在 a 上连续失败 → write 隔离；read 不受影响 ----
attempt(WRITE, 'remote-error');
attempt(WRITE, 'remote-error');
console.log(`--- a#write=${stateOf('a', WRITE)}，a#read=${stateOf('a', READ)} ---`);
attempt(READ, 'success'); // 读流量仍命中 a，写视角故障转移到 b
console.log(`--- write 视角候选: ${router.inspect('svc').methodRoutes.find((r) => r.method === WRITE)?.candidates}`);

// ---- t=1000：write 隔离到期 → 进入待探测，先占端点唯一名额 ----
now = 1_000;
router.tick();
const w1 = probe(WRITE);
probe(READ); // read 仍健康，没有探测轮 → 无名额可领

// ---- read 随后也失败隔离；t=2000 到期进入待探测，与 write 争抢唯一名额 ----
attempt(READ, 'remote-error');
attempt(READ, 'remote-error');
now = 2_000;
router.tick();
console.log(
  `--- a#read=${stateOf('a', READ)}，a#write=${stateOf('a', WRITE)}，端点在途=${router.inspect('svc').nodes[0].probeInFlight} ---`,
);
probe(READ); // 唯一名额被 write 的在途探测占着 → none

// write 成功释放名额（1/2，仍在探测），read 立即抢到
settle(w1, 'success');
const r1 = probe(); // 不指定方法：read < write，read 先得
probe(WRITE); // 名额再次占满 → none

// read 成功释放名额（1/2），write 补充；两方法按凭证所属方法各自结算
settle(r1, 'success');
const w2 = probe(WRITE);
settle(w2, 'success'); // write 2/2 → 恢复
const r2 = probe(READ); // read 补充
settle(r2, 'success'); // read 2/2 → 恢复
console.log(`--- 恢复后 a#read=${stateOf('a', READ)}，a#write=${stateOf('a', WRITE)} ---`);

console.log('\n--- 事件轨迹（带方法维度）---');
for (const e of router.events()) console.log(JSON.stringify(e));
console.log('\n--- 最终快照 ---');
console.log(JSON.stringify(router.inspect('svc'), null, 2));
