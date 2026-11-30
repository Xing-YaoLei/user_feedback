import { collectQuorum } from '../src/quorum-collector.ts';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// 本地合成数据：5 个副本、3 个故障域，各自固定延迟返回同一版本与字节。
const replicas = [
  { id: 'alpha', faultDomain: 'us-east' },
  { id: 'bravo', faultDomain: 'us-east' },
  { id: 'carlo', faultDomain: 'eu-west' },
  { id: 'delta', faultDomain: 'eu-west' },
  { id: 'echo', faultDomain: 'ap-south' },
];

const latencyMs = new Map([
  ['alpha', 30],
  ['bravo', 60],
  ['carlo', 150],
  ['delta', 260],
  ['echo', 100],
]);

const handle = collectQuorum({
  replicas,
  majorityThreshold: 3,
  minFaultDomains: 2,
  concurrencyLimit: 3,
  deadlineMs: 2000,
  adapter: async (replica) => {
    await sleep(latencyMs.get(replica.id) ?? 100);
    return { version: 7, bytes: new TextEncoder().encode('digest:v7') };
  },
});

const progress = setInterval(() => {
  console.log('progress:', handle.status());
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
