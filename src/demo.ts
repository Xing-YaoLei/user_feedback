/**
 * Local demo: two concurrent calls hit adjacent shards whose owners advertise
 * different generations, then one call is bounced through a temporary hint.
 *
 * Run with `npm run demo`.
 */

import {
  Router,
  RoutingClient,
  type BatchReplyEntry,
  type BatchTransportAdapter,
  type TransportAdapter,
  type TransportRequest,
  type TransportResponse,
} from './index.ts';

const calls: string[] = [];
const router = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });

/** A tiny in-process adapter; no network or external services involved. */
const transport: TransportAdapter = {
  async send(request: TransportRequest): Promise<TransportResponse> {
    const label = `${request.address}@${String(request.generation)}`;
    calls.push(`${label} <- key ${request.key}`);

    switch (request.address) {
      case 'seed:0':
        // Two disjoint ranges advertise different generations.
        return request.key < 1_000_000
          ? {
              kind: 'redirect',
              hint: {
                kind: 'permanent',
                start: 0,
                end: 1_000_000,
                address: 'shard-low:1',
                generation: 3,
              },
            }
          : {
              kind: 'redirect',
              hint: {
                kind: 'permanent',
                start: 1_000_000,
                end: 2_000_000,
                address: 'shard-high:1',
                generation: 7,
              },
            };
      case 'shard-low:1':
        return { kind: 'redirect', hint: { kind: 'temporary', address: 'shard-low:2' } };
      case 'shard-low:2':
        return { kind: 'ok', value: `low(${String(request.payload)})` };
      case 'shard-high:1':
        return { kind: 'ok', value: `high(${String(request.payload)})` };
      default:
        throw new Error(`unexpected address ${request.address}`);
    }
  },
};

const client = new RoutingClient({ router, transport, maxAttempts: 6, deadlineMs: 1000 });

const [low, high] = await Promise.all([
  client.call(10, 'alpha'),
  client.call(1_500_000, 'beta'),
]);

console.log('low  ->', JSON.stringify(low, null, 2));
console.log('high ->', JSON.stringify(high, null, 2));

console.log('\ntransport order:');
for (const line of calls) console.log(' ', line);

console.log('\nrouter after calls:');
for (const segment of router.snapshot()) {
  console.log(
    `  [${segment.start}, ${segment.end}) -> ${segment.address}@${segment.generation}`,
  );
}

/* -------------------------------------------------------------------------
 * Batch demo: one merged delivery per owner, with a completed item, a
 * permanent redirect, and a lost reply in the same round.
 * ---------------------------------------------------------------------- */

console.log('\n--- batch ---');

const batchRouter = new Router({ initialAddress: 'seed:0', initialGeneration: 0 });
const batchLog: string[] = [];

const batchTransport: BatchTransportAdapter = {
  async sendBatch(request) {
    batchLog.push(
      `${request.address}@${String(request.generation)} <- [${request.entries
        .map((entry) => `#${String(entry.id)}:key ${String(entry.key)}`)
        .join(', ')}]`,
    );

    const entries: BatchReplyEntry[] = [];
    for (const entry of request.entries) {
      if (request.address === 'seed:0') {
        if (entry.id === 0) {
          entries.push({ id: entry.id, response: { kind: 'ok', value: 'done' } });
        } else if (entry.id === 1) {
          entries.push({
            id: entry.id,
            response: {
              kind: 'redirect',
              hint: {
                kind: 'permanent',
                start: 0,
                end: 100,
                address: 'owner:1',
                generation: 1,
              },
            },
          });
        } else if (entry.id === 3) {
          entries.push({
            id: entry.id,
            response: { kind: 'ok', value: 'third-done' },
          });
        }
        // #2 is intentionally omitted: its reply is lost.
      } else {
        entries.push({
          id: entry.id,
          response: { kind: 'ok', value: `owner(${String(entry.payload)})` },
        });
      }
    }
    return { entries };
  },
};

const batchClient = new RoutingClient({
  router: batchRouter,
  batchTransport,
  maxAttempts: 4,
});

const batch = await batchClient.callBatch([
  { key: 10, payload: 'a' }, // #0 completes at the seed
  { key: 20, payload: 'b' }, // #1 permanent hint -> owner:1
  { key: 30, payload: 'c' }, // #2 reply lost -> unknown
  { key: 30, payload: 'd' }, // #3 same key as #2 -> blocked, never sent
  { key: 10, payload: 'e' }, // #4 waits for #0, then takes the new route
]);

console.log('batch deliveries:');
for (const line of batchLog) console.log(' ', line);

console.log('batch results:');
for (const result of batch.results) {
  const where =
    result.status === 'ok' ? ` @ ${result.address}` : ` (${result.status})`;
  const value =
    result.status === 'ok' ? ` = ${JSON.stringify(result.value)}` : '';
  console.log(`  #${String(result.index)} key ${String(result.key)}${where}${value}`);
}

