import { createHash } from 'node:crypto';
import { collectQuorum, type TwoPhaseReplicaAdapter } from '../src/quorum-collector.ts';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// 本地合成数据：5 个副本、3 个故障域。第一阶段只回摘要（很小），第二阶段才回完整字节。
const replicas = [
  { id: 'alpha', faultDomain: 'us-east' },
  { id: 'bravo', faultDomain: 'us-east' },
  { id: 'carlo', faultDomain: 'eu-west' },
  { id: 'delta', faultDomain: 'eu-west' },
  { id: 'echo', faultDomain: 'ap-south' },
];

// 模拟“大对象正文”：摘要固定 32 字节，正文则按副本延迟后才传输。
const PAYLOAD = new TextEncoder().encode(
  `the-quorum-payload:${'x'.repeat(256)}`,
);

const sha256 = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(createHash('sha256').update(bytes).digest());

const summaryLatencyMs = new Map([
  ['alpha', 20],
  ['bravo', 40],
  ['carlo', 60],
  ['delta', 80],
  ['echo', 50],
]);
const bodyLatencyMs = 120;

const twoPhaseAdapter: TwoPhaseReplicaAdapter = {
  // 第一阶段：只返回版本与内容摘要，不拉取完整字节。
  async fetchSummary(replica) {
    await sleep(summaryLatencyMs.get(replica.id) ?? 50);
    return { version: 7, digest: sha256(PAYLOAD) };
  },
  // 第二阶段：仅在候选组仍有机会成组时才被调用，回传完整字节。
  async fetchBody(_replica, summary) {
    await sleep(bodyLatencyMs);
    return { version: summary.version, bytes: PAYLOAD };
  },
  computeDigest: sha256,
};

const handle = collectQuorum({
  replicas,
  majorityThreshold: 3,
  minFaultDomains: 2,
  concurrencyLimit: 3, // 摘要尝试与正文取回共用这 3 个名额
  deadlineMs: 2000,
  twoPhaseAdapter,
});

const progress = setInterval(() => {
  const status = handle.status();
  console.log(
    `progress: summaries=${status.summariesReceived} bodyFetches=${status.bodyFetchesStarted} inFlight=${status.inFlight}`,
  );
}, 80);

const outcome = await handle.outcome;
clearInterval(progress);
console.log('outcome:', outcome.kind);
if (outcome.kind === 'success') {
  console.log('  version:', outcome.version);
  console.log('  fault domains:', outcome.faultDomains.join(', '));
  console.log('  replicas:', outcome.replicaIds.join(', '));
}
await handle.whenIdle();
console.log('final status:', handle.status());
